// Compaction of what the module keeps (module/core/compact.js): as the
// outermost call returns, once the kept memory holds twice what the last
// compaction walked and a page besides, the host asks the module to keep only
// what its roots reach. State replaced call after call stays bounded, every
// kind of value survives the move with its identity (Map keys, closures'
// cells, slices, views), the host's own storage never moves, and
// `memory.reset()` still returns the module to its start.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onWasi, onKernel, belowOpt, stressed } from './_matrix.js'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { oracle, jz, compile } from './util.js'
import { instantiate } from '../interop.js'
import { bounded } from './_bounded.js'

// Calls `step(i)` on both the module and the oracle, comparing each result;
// counts the compactions (the kept memory shrinking between calls) and the peak.
// (`walks`: up to four times as many, till what the calls leave is worth a walk: an object of one field is eight bytes)
const drive = (src, n, opts, label = '', walks = false) => {
  const want = oracle(src), { exports, memory } = jz(src, opts)
  let last = 0, compactions = 0, peak = 0
  for (let i = 0; i < n || walks && !compactions && counted() && i < 4 * n; i++) {
    const got = exports.step(i), expect = want.step(i)
    is(got, expect, `${label} step(${i})`)
    const used = memory.used
    if (used < last) compactions++
    last = used
    if (used > peak) peak = used
  }
  return { exports, memory, want, compactions, peak }
}

const STATE = {
  object: `let st = { x: 0, y: 'a' }; export const step = (i) => { st = { x: st.x + i, y: st.y + (i % 7) }; if (st.y.length > 200) st = { x: st.x, y: 'a' }; return st.x + st.y.length }`,
  spread: `let st = { a: 1, b: 2, c: [1] }; export const step = (i) => { st = { ...st, a: i, c: [...st.c, i].slice(-5) }; return st.a + st.b + st.c.length + st.c[0] }`,
  particles: `let ps = [{x:0,vx:1},{x:1,vx:2},{x:2,vx:3}]; export const step = (i) => { ps = ps.map(p => ({ x: p.x + p.vx, vx: p.vx })); return ps[0].x + ps[2].x }`,
  buffer: `let a = new Float64Array(64); export const step = (i) => { const b = new Float64Array(64); for (let k = 0; k < 64; k++) b[k] = a[k] + k; a = b; return a[3] + a[63] }`,
  log: `let log = ''; export const step = (i) => { log = log + String.fromCharCode(97 + i % 26); if (log.length > 300) log = log.slice(100); return log.length + log.charCodeAt(0) }`,
  map: `const m = new Map(); export const step = (i) => { m.set('k' + (i % 97), { n: i }); let s = 0; for (const [k, v] of m) s += v.n + k.length; return s }`,
  history: `const hist = []; export const step = (i) => { hist.push({ t: i, v: i * 2 }); if (hist.length > 100) hist.shift(); let s = 0; for (let k = 0; k < hist.length; k += 10) s += hist[k].v; return s }`,
}

// The O0 leg compiles without the rewind, and without it nothing compacts:
// the programs still agree with the host there, the counts are not asserted.
const counted = () => !belowOpt(1)

test('compact: state replaced call after call stays bounded', () => {
  for (const [name, src] of Object.entries(STATE)) {
    const { memory, compactions, peak } = drive(src, 4000, undefined, name, true)
    if (!counted()) continue
    // (a count of compactions is the policy's: under the stress form the host walks at every
    // return, and the memory a call uses never falls by a walk's worth between two calls)
    if (!stressed()) ok(compactions >= 1, `${name}: compacted (${compactions})`)
    ok(peak < 300 * 1024, `${name}: peak ${peak} bytes stays under 300 KB`)
    ok(memory.used < 120 * 1024, `${name}: ${memory.used} bytes kept after 4000 calls`)
  }
})

// The host reads the heap's top as soon as the calls since its last look may
// have passed the threshold (interop.js `settle`), where it read it at every
// sixteenth return: fifteen calls each replacing a megabyte of kept state grew
// the memory to 17 MB before the sixteenth walked; now 4.
test('compact: the host walks at the return that passes its threshold, not at the sixteenth', () => {
  // (the JS host's own pace: it reads a WASI module's heap at every sixteenth return alone)
  if (onWasi() || !counted() || stressed()) return
  const src = `let st = null; export const step = (i) => { st = new Float64Array(131072); st[0] = i; return st[0] }`
  const { exports, memory } = jz(src), want = oracle(src)
  for (let i = 0; i < 15; i++) is(exports.step(i), want.step(i), `step(${i})`)
  ok(memory.buffer.byteLength <= 8 << 20, `fifteen calls of a megabyte each keep the memory within 8 MB (${memory.buffer.byteLength >> 20} MB)`)
})

test('compact: off, the replaced state accumulates', () => {
  const { memory, compactions } = drive(STATE.particles, 3000, { optimize: { compact: false } }, 'particles off')
  is(compactions, 0, 'no compaction')
  ok(memory.used > 200 * 1024, `grows without compaction (${memory.used})`)
})

const KINDS = {
  slices: `let parts = []; const base = 'the quick brown fox jumps over the lazy dog'; export const step = (i) => { parts.push(base.slice(i % 20, i % 20 + 9)); if (parts.length > 40) parts = parts.slice(20); return parts.join('|').length + parts[0].charCodeAt(2) }`,
  template: `let s = 'x'; export const step = (i) => { s = \`\${i}-\${s.slice(0, 20)}-\${i * 2}\`; return s.length + s.charCodeAt(1) }`,
  shifted: `let a = []; export const step = (i) => { a.push({ i }, { i: i + 1 }); if (a.length > 30) a.splice(0, 7); if (i % 5 == 0) a.shift(); if (i % 13 == 0) a = a.slice().sort((p, q) => q.i - p.i); return a.length + a[0].i + a[a.length - 1].i }`,
  mapObjKeys: `const m = new Map(); let keys = []; export const step = (i) => { const k = { id: i }; keys.push(k); m.set(k, i * 3); if (keys.length > 50) { m.delete(keys.shift()) } let s = 0; for (const k of keys) s += m.get(k); return s + m.size }`,
  setObjKeys: `const s = new Set(); let held = []; export const step = (i) => { const o = [i]; held.push(o); s.add(o); if (held.length > 20) s.delete(held.shift()); let c = 0; for (const o of held) if (s.has(o)) c++; return c + s.size }`,
  // array keys that grow, shift and take properties while a Set and a Map hold them (collection/identity.js)
  grownKeys: `const s = new Set(), m = new Map(); let held = []; export const step = (i) => { const o = [i]; held.push(o); s.add(o); m.set(o, i); for (const a of held) a.push(i); if (i % 3 == 0) held[0].shift(); if (i % 4 == 0) o.tag = i; if (held.length > 20) { const d = held.shift(); s.delete(d); m.delete(d) } let c = 0; for (const a of held) if (s.has(a)) c += m.get(a) + a.length + (a.tag ?? 0); return c + s.size + m.size }`,
  // keys with a dictionary of properties, shifted: the dictionary moves to the global table and on in a compaction
  shiftedDictKeys: `const s = new Set(); let held = []; export const step = (i) => { const o = [i, i, i]; o['k' + (i % 3)] = i; held.push(o); s.add(o); for (const a of held) { a.push(i); a.shift() } if (held.length > 20) s.delete(held.shift()); let c = 0; for (const a of held) if (s.has(a)) c += (a['k' + (a[0] % 3)] ?? 1) + a.length; return c + s.size }`,
  closures: `let counters = []; const mk = (start) => { let n = start; return () => ++n }; export const step = (i) => { counters.push(mk(i)); if (counters.length > 30) counters = counters.slice(10); let s = 0; for (const c of counters) s += c(); return s }`,
  closureCells: `let fs = []; export const step = (i) => { const o = { v: i, arr: [i] }; let m = i; fs.push(() => { m += o.v; o.arr.push(m); return o.arr.length + m }); if (fs.length > 15) fs = fs.slice(5); let s = 0; for (const f of fs) s += f(); return s }`,
  tree: `let tree = { l: null, r: null, v: 0 }; const ins = (t, v) => t == null ? { l: null, r: null, v } : v < t.v ? { l: ins(t.l, v), r: t.r, v: t.v } : { l: t.l, r: ins(t.r, v), v: t.v }; const sum = (t) => t == null ? 0 : t.v + sum(t.l) + sum(t.r); export const step = (i) => { tree = ins(tree, (i * 7919) % 1000); if (i % 50 == 49) tree = { l: null, r: null, v: i }; return sum(tree) }`,
  numberSlots: `let st = { a: 0.5, b: 1e300, c: -0 }; export const step = (i) => { st = { a: st.a * 1.0001 + i, b: st.b / 2 || i, c: st.c - i }; return st.a + st.b + st.c }`,
  nanPayload: `let st = { v: NaN, w: 0 }; const dv = new DataView(new ArrayBuffer(8)); export const step = (i) => { dv.setBigUint64(0, 0x7FF8800000001000n + BigInt(i), true); st = { v: dv.getFloat64(0, true), w: st.w + i }; return (st.v !== st.v ? 1 : 0) + st.w }`,
  views: `let views = []; export const step = (i) => { const buf = new Float32Array(16); for (let k = 0; k < 16; k++) buf[k] = i + k; views.push(buf.subarray(4, 12)); if (views.length > 10) views = views.slice(5); let s = 0; for (const v of views) s += v[0] + v.length; return s }`,
  dataViews: `let dvs = []; export const step = (i) => { const b = new ArrayBuffer(16); const dv = new DataView(b); dv.setInt32(4, i, true); dvs.push(dv); if (dvs.length > 8) dvs = dvs.slice(4); let s = 0; for (const d of dvs) s += d.getInt32(4, true); return s }`,
  bigints: `let acc = 1n; let list = []; export const step = (i) => { acc = acc * 3n % 1000000007n; list.push(acc + BigInt(i)); if (list.length > 20) list = list.slice(10); let s = 0n; for (const b of list) s += b; return Number(s % 1000n) }`,
  json: `let st = { a: 1, b: [1, 2], c: 'x' }; export const step = (i) => { st = JSON.parse(JSON.stringify({ a: st.a + i, b: st.b.concat([i]).slice(-4), c: st.c + (i % 3) })); if (st.c.length > 10) st.c = 'x'; return st.a + st.b.length + st.c.length }`,
  classes: `class V { constructor(x, y) { this.x = x; this.y = y } add(o) { return new V(this.x + o.x, this.y + o.y) } get len() { return this.x + this.y } } let v = new V(0, 0); export const step = (i) => { v = v.add(new V(i, 1)); return v.len }`,
  dynProps: `const cfg = { a: 1 }; export const step = (i) => { cfg['p' + (i % 5)] = [i]; let s = 0; for (const k in cfg) s += cfg[k].length ?? cfg[k]; return s }`,
  forIn: `let o = {}; export const step = (i) => { o['k' + (i % 31)] = { v: i }; if (i % 200 == 199) o = {}; let s = 0; for (const k in o) s += o[k].v; return s }`,
  errors: `let last = null; export const step = (i) => { try { if (i % 3 == 0) throw new Error('e' + i); last = { ok: i } } catch (e) { last = { msg: e.message } } return last.ok ?? last.msg.length }`,
  regex: `let last = /a(b+)c/; let found = []; export const step = (i) => { const m = last.exec('xxab' + 'b'.repeat(i % 4) + 'cyy'); found.push(m ? m[1] : '-'); if (found.length > 10) found = found.slice(5); return found.join('').length }`,
  holes: `let a = []; export const step = (i) => { a[i % 40] = i; if (i % 7 == 0) delete a[(i + 3) % 40]; let s = 0, c = 0; for (let k = 0; k < a.length; k++) if (k in a) { s += a[k]; c++ } return s + c }`,
  // arrays whose named properties live in records (module/collection/record.js)
  records: `const tag = (n, at) => (Array.isArray(n) && (n.loc = at), n); let nodes = []; export const step = (i) => { const a = tag([i, [i + 1]], i * 3); a[1].loc = 'in' + i; if (i & 1) { a.b = [i]; a.c = i } else { a.c = -i; a.b = 'x' } nodes.push(a); if (nodes.length > 30) nodes = nodes.slice(10); let s = 0; for (const n of nodes) s += n.loc + n[1].loc.length + Object.keys(n).length + (Array.isArray(n.b) ? n.b[0] : n.b.length) + n.c; return s }`,
}

// A numeric array written in place leaves nothing to compact.
const IN_PLACE = new Set(['holes'])

test('compact: every kind of value survives the move', () => {
  for (const [name, src] of Object.entries(KINDS)) {
    const { compactions } = drive(src, 3000, undefined, name, !IN_PLACE.has(name))
    if (!IN_PLACE.has(name) && counted() && !stressed()) ok(compactions >= 1, `${name}: compacted (${compactions})`)
  }
})

// A BigInt's eight bytes and a view's descriptor have no header: the word before one is the end of
// whatever was made before it. Ones there (a negative BigInt, a typed array's last element) read
// as a shifted array's base record, the walk followed the word before as its forward and the
// block, never marked, went with the move: a sum of BigInts off by the freed ones, a subarray
// reading another's bytes, a DataView past its bounds (each a kernel here, wrong from its fifth
// call at level 2 and up until the walk asked the pointer's kind first).
const HEADERLESS = {
  negativeBigints: `let list = []; export const step = (i) => { const junk = []; for (let k = 0; k < 2000; k++) junk.push({ k }); list.push(-1n - BigInt(i % 7)); list.push(BigInt(i) * 7n + BigInt(junk.length)); let s = 0n; for (const b of list) s += b; return Number(s % 100000n) }`,
  bigintAfterOnes: `let list = []; export const step = (i) => { const junk = []; for (let k = 0; k < 2000; k++) junk.push({ k }); const a = new Int32Array(2); a[1] = -1; list.push(BigInt(i) * 7n + BigInt(a[1])); let s = 0n; for (const b of list) s += b; return Number(s % 100000n) + junk.length }`,
  subarrayAfterOnes: `let views = []; export const step = (i) => { const junk = []; for (let k = 0; k < 2000; k++) junk.push({ k }); const a = new Int32Array(2); a[0] = i; a[1] = -1; views.push(a.subarray(0, 1)); let s = 0; for (const v of views) s += v[0]; return s + junk.length }`,
  subarrayOfBytes: `let views = []; export const step = (i) => { const junk = []; for (let k = 0; k < 2000; k++) junk.push({ k }); const a = new Uint8Array(8).fill(255); a[0] = i & 127; views.push(a.subarray(0, 4)); let s = 0; for (const v of views) s += v[0] + v[3]; return s + junk.length }`,
  dataViewAfterOnes: `let dvs = []; export const step = (i) => { const junk = []; for (let k = 0; k < 2000; k++) junk.push({ k }); const b = new ArrayBuffer(8); const w = new Int32Array(b); w[0] = i; w[1] = -1; dvs.push(new DataView(b)); let s = 0; for (const d of dvs) s += d.getInt32(0, true); return s + junk.length }`,
}
test('compact: a block with no header after a word of ones', () => {
  for (const level of levels(2, 0, 3, 'size'))
    for (const [name, src] of Object.entries(HEADERLESS)) drive(src, 60, { optimize: { level } }, `${name} O${level}`)
})

test('compact: the same programs at every level', () => {
  for (const level of levels(0, 1, 3, 'size'))
    for (const name of ['spread', 'log', 'history']) drive(STATE[name], 1200, { optimize: { level } }, `${name} O${level}`)
})

test('compact: what the host holds does not move', () => {
  const src = `let st = { items: [] }
    export const churn = (i) => { st = { items: [...st.items, { i }].slice(-20) }; return st.items.length }
    export const sum = (buf) => { let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i]; return s }
    export const view = () => { const t = new Float64Array(8); for (let i = 0; i < 8; i++) t[i] = i * 3; return t }`
  const { exports, memory } = jz(src)
  // storage the host made before the state churns is below the floor
  const data = new Float64Array(64).map((_, i) => i + 0.5)
  const buf = memory.Float64Array(data)
  let last = 0, compactions = 0
  for (let i = 0; i < 3000; i++) { exports.churn(i); if (memory.used < last) compactions++; last = memory.used }
  if (counted() && !stressed()) ok(compactions >= 1, `compacted (${compactions})`)
  is(exports.sum(buf), data.reduce((a, b) => a + b, 0), 'the host\'s buffer reads as made')
  // a view the host received pins the heap below it (without compaction the
  // heap grows past the buffer and the view detaches, as documented)
  if (!counted()) return
  const v = exports.view()
  const before = Array.from(v)
  for (let i = 0; i < 3000; i++) exports.churn(i)
  is(Array.from(v), before, 'the returned view still reads its values')
  is(exports.sum(buf), data.reduce((a, b) => a + b, 0), 'and the buffer too')
})

// A view the host holds detaches as the memory grows, so a compaction the host
// asks for never grows it to lay out its scratch: a render loop's pixel buffer,
// returned once and painted every frame, stays attached while the kept state
// above it (a density field, a point) is walked every sixteenth call.
test('compact: a returned view outlives the compactions of the calls after it', () => {
  const src = `let px, dens, st
    export const resize = (w, h) => { px = new Uint32Array(w * h); dens = new Uint32Array(w * h); st = new Float64Array(2); return px }
    export const frame = (k) => { for (let i = 0; i < px.length; i++) { dens[i] = dens[i] + k; px[i] = dens[i] } st[0] = k }`
  for (const [w, h] of [[300, 200], [640, 400], [1000, 600]]) {
    const { exports } = jz(src)
    const px = exports.resize(w, h)
    for (let i = 0; i < 48; i++) exports.frame(1)
    is(px.length, w * h, `${w}×${h}: the view stays attached`)
    is(px[w * h - 1], 48, `${w}×${h}: and reads what the frames wrote`)
  }
})

// Once the program's own allocation grew the memory, the views handed before
// are detached, and the compaction may grow it for its scratch again. Under a
// memory maximum each grow fits exactly, with no room to spare: a program that
// returned one view still has its garbage collected, not an out-of-memory.
test('compact: once the program grew the memory past its views, a compaction grows it again', () => {
  if (!counted()) return
  const src = `let px, junk
    export const resize = (n) => { px = new Uint32Array(n); return px }
    export const step = (i) => { junk = new Float64Array(2048); junk[0] = i; return junk[0] + px.length }`
  const { exports, memory } = jz(src, { maxMemory: 170 })
  exports.resize(786432)
  let wrong = 0, compactions = 0, last = 0, threw = null
  try {
    for (let i = 0; i < 800; i++) {
      if (exports.step(i) !== i + 786432) wrong++
      if (memory.used < last) compactions++
      last = memory.used
    }
  } catch (e) { threw = e.message }
  is(threw, null, 'no out-of-memory')
  is(wrong, 0, 'every step answers')
  if (!stressed()) ok(compactions >= 2, `compacted past the first grow (${compactions})`)
})

// A compaction that may not grow claims, before it rewrites a pointer, the
// room the table of named properties kept by address rebuilds in
// (`__gc_rekey_dyn`): a memory that cannot give it leaves the heap as it was,
// so the rebuild neither grows the memory a view shows nor leaves the moved
// closures' properties at their old offsets.
test('compact: a compaction that may not grow claims the room the props table rebuilds in', () => {
  if (!counted()) return
  const src = `let kept = [], buf = new Float64Array(4)
    export const view = () => buf
    export const step = (i) => {
      for (let k = 0; k < 40; k++) { const f = () => i * 40 + k; f.tag = i * 40 + k; kept.push(f) }
      if (kept.length > 6000) kept = kept.slice(kept.length >> 1)
    }
    export const check = () => { let bad = 0; for (let k = 0; k < kept.length; k++) if (kept[k].tag !== kept[k]()) bad++; return bad }`
  for (const level of levels(2, 3)) {
    const { exports, memory } = jz(src, { optimize: level })
    let bad = 0, held = 0, grew = 0, last = 0, buf = memory.buffer
    exports.view()
    for (let i = 0; i < 1000; i++) {
      exports.step(i)
      if (memory.used < last) memory.buffer === buf ? held++ : grew++
      last = memory.used
      if (i % 16 === 15) bad += exports.check()
      buf = memory.buffer
      exports.view()
    }
    // (under the stress form every call compacts, one whose own allocation grew the memory
    // past the view among them, which detaches it first and lets the walk grow it: interop.js `settle`)
    if (!stressed()) {
      ok(held >= 1, `O${level}: compacted within the memory a view showed (${held})`)
      is(grew, 0, `O${level}: no call that compacted grew the memory the view showed`)
    }
    is(bad, 0, `O${level}: every closure keeps its property`)
  }
})

// Within one call, a loop whose iteration allocates and keeps some of it
// compacts what it keeps in place (optimize/loop-compact.js): the carried
// string, array or object stays, and every one it replaced goes.
const LOOPS = {
  prefix: `export const f = n => { let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; return s.length * 7 + s.charCodeAt(0) + s.charCodeAt(s.length - 1) }`,
  // a loop right after another, each carrying its own growing value: each compacts
  prefixTwice: `export const f = n => { let s = '', t = '', i = 0, j = 0; while (i++ < n) s = (i % 10) + s; while (j++ < n) t = (j % 7) + t; return s.length * 7 + t.length + s.charCodeAt(0) + t.charCodeAt(t.length - 1) }`,
  // a test that writes what it reads, asked once a round however the site asks it
  countdown: `export const f = n => { let s = '', k = n + 1; while (--k) s = (k % 10) + s; return s.length * 3 + s.charCodeAt(0) + s.charCodeAt(s.length - 1) }`,
  concat: `export const f = n => { let a = []; for (let i = 0; i < n; i++) { a = a.concat([i]); if (a.length > 50) a = a.slice(25) } return a.length + a[0] + a[a.length - 1] }`,
  object: `export const f = n => { let cur = { x: 0, tag: 'a', list: [1] }; for (let i = 0; i < n; i++) { cur = { x: cur.x + i, tag: cur.tag + (i % 3), list: [...cur.list, i].slice(-4) }; if (cur.tag.length > 20) cur = { ...cur, tag: 'z' } } return cur.x + cur.tag.length + cur.list[0] + cur.list.length }`,
  map: `export const f = n => { let a = [1, 2, 3, 4]; for (let i = 0; i < n; i++) a = a.map(x => x + i); return a[0] + a[3] }`,
  shifted: `export const f = n => { let a = []; for (let i = 0; i < 40; i++) a.push({ i: -i }); for (let i = 0; i < n; i++) { a.push({ i }); a.shift() } let s = 0; for (const o of a) s += o.i; return s + a.length }`,
  mapKeys: `export const f = n => { const m = new Map(); let keys = []; for (let i = 0; i < n; i++) { const k = { id: i }; keys.push(k); m.set(k, i * 3); if (keys.length > 50) m.delete(keys.shift()) } let s = 0; for (const k of keys) s += m.get(k); return s + m.size }`,
  // a Set made at the heap top before the loop grows in place inside it, across the loop's mark
  setGrows: `export const f = n => { const s = new Set(); let t = ''; for (let i = 0; i < n; i++) { if (i % 50 === 0) for (let k = 0; k < 40; k++) s.add(i * 40 + k); t = (i % 10) + t } let c = 0; for (const x of s) c = (c + x) % 1000003; return c + s.size + t.length }`,
  closures: `export const f = n => { let fs = []; for (let i = 0; i < n; i++) { let c = i; fs.push(() => ++c); if (fs.length > 30) fs = fs.slice(10) } let s = 0; for (const g of fs) s += g() + g(); return s }`,
  views: `export const f = n => { let views = []; for (let i = 0; i < n; i++) { const buf = new Float32Array(16); for (let k = 0; k < 16; k++) buf[k] = i + k; views.push(buf.subarray(4, 12)); if (views.length > 10) views = views.slice(5) } let s = 0; for (const v of views) s += v[0] + v.length; return s }`,
  typed: `export const f = n => { let a = new Float64Array(32); for (let i = 0; i < n; i++) { const b = new Float64Array(32); for (let k = 0; k < 32; k++) b[k] = a[k] + k; a = b } return a[3] + a[31] }`,
  json: `export const f = n => { let st = { a: 1, b: [1, 2], c: 'x' }; for (let i = 0; i < n; i++) { st = JSON.parse(JSON.stringify({ a: st.a + i, b: st.b.concat([i]).slice(-4), c: st.c + (i % 3) })); if (st.c.length > 10) st.c = 'x' } return st.a + st.b.length + st.c.length }`,
  tokens: `export const f = n => { let out = []; const src = 'let x = 10 + y * (3 - z);'; for (let r = 0; r < n; r++) { const toks = []; let i = 0; while (i < src.length) { const ch = src[i]; if (ch == ' ') { i++; continue } let j = i; while (j < src.length && src[j] != ' ') j++; toks.push(src.slice(i, j)); i = j } out.push(toks.join('|')); if (out.length > 10) out = out.slice(5) } return out.join('').length }`,
  param: `const fill = (bag, i) => { bag.items.push({ i }); if (bag.items.length > 40) bag.items = bag.items.slice(20) }; export const f = n => { const bag = { items: [] }; for (let i = 0; i < n; i++) fill(bag, i); let s = 0; for (const it of bag.items) s += it.i; return s }`,
  numbers: `export const f = n => { let st = { a: 0.5, b: 1e300, c: -0 }; for (let i = 0; i < n; i++) st = { a: st.a * 1.0001 + i, b: st.b / 2 || i, c: st.c - i }; return st.a + st.b + st.c }`,
  forIn: `export const f = n => { let o = {}; for (let i = 0; i < n; i++) { o['k' + (i % 31)] = { v: i }; if (i % 200 == 199) o = {} } let s = 0; for (const k in o) s += o[k].v; return s }`,
}

test('compact: a loop keeps what it carries and no more', () => {
  for (const [name, src] of Object.entries(LOOPS)) {
    const want = oracle(src), { exports, memory } = jz(src)
    for (const n of [7, 250, 4000]) is(exports.f(n), want.f(n), `${name} f(${n})`)
    if ((name === 'prefix' || name === 'prefixTwice' || name === 'concat' || name === 'json') && counted()) {
      // unbounded, the prefix string alone would reach 3.6 GB; a loop compacts
      // past 2 MB of slack (34 MB of memory at the former 16), and wasm memory
      // grows by doubling.
      exports.f(60000)
      const mb = name === 'prefixTwice' ? 16 : 8
      ok(memory.buffer.byteLength <= mb * 1024 * 1024, `${name}: 60000 iterations stay within ${mb} MB (${Math.round(memory.buffer.byteLength / 1024)} KB)`)
    }
  }
})

test('compact: loops at every level', () => {
  for (const level of levels(0, 1, 3, 'size'))
    for (const name of ['prefix', 'shifted', 'closures', 'json']) {
      const src = LOOPS[name], want = oracle(src), { exports } = jz(src, { optimize: { level } })
      for (const n of [7, 3000]) is(exports.f(n), want.f(n), `${name} O${level} f(${n})`)
    }
})

test('compact: a site roots the locals live at the loop, not every pointer the function holds', () => {
  if (!counted()) return
  // a, b, c are read before the loop only: dead at its top, not roots; the
  // carried s is one, with n as the parameter the loop reads.
  const src = `export const f = n => { const a = [n], b = 'x' + n, c = { v: n }; let t = a.length + b.length + c.v; let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; return s.length + t }`
  const want = oracle(src), { exports } = jz(src)
  for (const n of [5, 3000]) is(exports.f(n), want.f(n), `f(${n})`)
  const wat = compile(src, { wat: true })
  const sites = wat.split('call $__gc_begin').slice(1).map(site => (site.slice(0, site.indexOf('call $__gc_walk')).match(/call \$__gc_mark/g) ?? []).length)
  ok(sites.length > 0, 'the loop has a compaction site')
  ok(/\(global\.get \$__g_cost\)/.test(wat), 'a site takes what the compaction walked as the next trigger')
  for (const marks of sites) ok(marks >= 1 && marks <= 6, `a site marks its live roots only (${sites.join(' ')})`)
})

// A pointer a loop's top still leads to is a root wherever its reads are:
// past the loop, past a break, in a handler, in an enclosing loop's next
// round, or written in the loop and read after it. Each runs the loop long
// enough to compact several times; a missed root would read moved memory.
const LIVE = {
  after: `export const f = n => { const a = [n, n + 1]; let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; return s.length + a[1] }`,
  broken: `export const f = n => { const a = { v: n }; let s = ''; for (let i = 0; ; i++) { s = (i % 10) + s; if (i == n - 1) break } return s.length + a.v }`,
  // a labeled break out of a compacting inner loop, a continue of its outer, and work after the inner loop in the outer's body
  labeled: `export const f = n => { const a = [n]; let s = '', t = 0; outer: for (let r = 0; r < 4; r++) { for (let i = 0; ; i++) { s = (i % 10) + s; if (i == n - 1) break outer; if (i % 1000 == 999) continue outer } t += 1 } for (let r = 0; r < 3; r++) { let k = 0; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i == n - 1) break; k++ } t += k; s = s.slice(0, 10) } return s.length + a[0] + t }`,
  written: `export const f = n => { let last = [0]; let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i % 1000 == 0) last = [i] } return s.length + last[0] }`,
  caught: `export const f = n => { const a = [n]; let s = '', c = 0; for (let i = 0; i < n; i++) { try { s = (i % 10) + s; if (i % 5000 == 4999) throw new Error('x') } catch (e) { c += a[0] } } return s.length + c }`,
  outer: `export const f = n => { let s = '', t = 0; for (let r = 0; r < 3; r++) { const b = [r + 1]; for (let i = 0; i < n; i++) s = (i % 10) + s; t += b[0]; s = s.slice(0, 100) } return s.length + t }`,
  // the caller's binding of an array the inlined callee grows: live across
  // the inlined loop, it names the array's old block, a stub once it grew
  inlined: `const g = (log, n) => { let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i % 500 == 0) log.push({ i, s: s.length }) } return s.length }; export const f = n => { const log = []; const r = g(log, n); let t = 0; for (const e of log) t += e.i + e.s; return r + t }`,
  // the caller's binding of a container the callee's loop grows: a Map, and
  // an array reached through an object's field the callee read once
  mapAlias: `const g = (m, n) => { let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i % 100 == 0) m.set('k' + i, { i }) } return s.length }; export const f = n => { const m = new Map(); const r = g(m, n); let t = 0; for (const [k, v] of m) t += v.i + k.length; return r + t + m.size }`,
  fieldAlias: `const g = (o, n) => { const l = o.list; let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i % 500 == 0) l.push({ i }) } return s.length }; export const f = n => { const o = { list: [] }; const r = g(o, n); let t = 0; for (const e of o.list) t += e.i; return r + t + o.list.length }`,
  // a container a closure captures and grows in its loop, reached through
  // the environment address the closure took at its entry
  captured: `export const f = n => { const log = []; const g = () => { let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i % 500 == 0) log.push({ i, s: s.length }) } return s.length }; const r = g(); let t = 0; for (const e of log) t += e.i + e.s; return r + t }`,
  // a closure named before it is defined, read by the loop through its binding's cell: the Map
  // its calls number keys in grows in the loop, and no root but the cell leads to it
  // a value the loop made, filed into an older object it took from a table and then deleted from
  // it: a caller alone holds the object, which only the escape log names to the walk
  dropped: `const fill = (table, n, depth) => { if (depth > 0) return fill(table, n, depth - 1); let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; const o = table.get(i); if (o) { o.v = ['x' + i]; table.delete(i) } } return s.length }
    export const f = n => { const nodes = [], table = new Map(); for (let i = 0; i < 50; i++) { const o = { v: null }; nodes.push(o); table.set(i * 97, o) } const r = fill(table, n, 1); let t = 0; for (const o of nodes) t += o.v ? o.v[0].length : 0; return r + t }`,
  cell: `export const f = n => { const ids = new Map(); const id = (s) => { let v = ids.get(s); if (v == null) { v = '#' + ids.size; ids.set(s, v) } return v }; const walk = (t) => Array.isArray(t) ? id(t.map(leaf).join(' ')) : leaf(t); const leaf = (x) => Array.isArray(x) ? walk(x) : id('v' + x); let s = 0; for (let i = 0; i < n; i++) s += leaf([i % 997, [i % 7, [i % 3]]]).length; return s }`,
  // a module array of the static data the loop stores into and grows (its stub left there)
  static: `const at = [0, 0], grown = [1]
    export const f = n => { let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i % 1000 == 0) { at[(i / 1000) & 1] = { v: i }; grown.push([i]) } } return s.length + at[0].v + at[1 & (n > 1000)].v + grown[grown.length - 1][0] + grown.length }`,
}

test('compact: every pointer a loop still leads to survives its compactions', () => {
  if (!counted()) return
  for (const [name, src] of Object.entries(LIVE)) {
    const want = oracle(src), { exports } = jz(src)
    for (const n of [7, 60000]) is(exports.f(n), want.f(n), `${name} f(${n})`)
  }
})

// A value a module binding takes in a loop is logged by its own address (module/core/reach.js
// `__esc_root`), above the loop's floor: a loop site's walk forwards that entry with the move, and the
// frame around reads it as a way in as it returns. Dropped for lying above the floor, the frame read that
// nothing escaped and gave the binding's string back, which the next call's object overwrote (`len()` 0,
// `head()` empty). The stress form's: the loop's end walk after its last store, which a walk at every
// round brings. LIVE's `dropped`, a loop that walks from the log, writes the log's path into the module.
test('compact: a value a loop gave a module binding outlives the loop\'s walks and the frame around', () => {
  if (!stressed() || !counted()) return
  const src = `const q = [{ y: 1 }]
    export const obj = () => { q[0].y = { v: 1 }; return 0 }
    let t = ''
    export const add = (n) => { for (let i = 0; i < n; i++) t += 'w' + i; return t.length }
    export const len = () => t.length
    export const head = () => t.slice(0, 8)
    ${LIVE.dropped}`
  for (const optimize of levels(2, 3)) {
    const want = oracle(src), { exports: m } = jz(src, { optimize })
    is([m.add(20), m.obj(), m.len(), m.head()].join(), [want.add(20), want.obj(), want.len(), want.head()].join(), `O${optimize}: add(20) obj() len() head()`)
  }
})

// The log each loop site asks its kernel for (module/core/compact.js `__gc_begin`): 1 a site whose
// roots name every block its iterations store into, 2 one that walks from the escape log as well;
// the host's compaction asks 0.
const siteLogs = (wat) => [...wat.matchAll(/\(call \$__gc_begin\b/g)].map(m => {
  let depth = 0, end = m.index
  for (; end < wat.length; end++) { if (wat[end] === '(') depth++; else if (wat[end] === ')' && --depth === 0) break }
  return Number(wat.slice(m.index, end + 1).match(/\(i32\.const (\d)\)\s*\)$/)?.[1])
}).filter(log => log !== 0)

// A store into a name of the loop's function that every walk of its site reaches (a declaration or a
// parameter written only where it is declared, not rebound in the loop, or a module const, a global
// every walk roots) needs no escape log: the walk reaches the block and reads what it holds then. A
// record taken from a table and deleted from it (LIVE's `dropped`) is no such name: its loop walks
// from the log.
test('compact: a loop that stores only into names its walk reaches reads no escape log', () => {
  if (!counted()) return
  const src = `const fill = (out, bag, n, depth) => { if (depth > 0) return fill(out, bag, n, depth - 1); let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; out.push({ i, s: s.length }); bag.last = [i] } return s.length }
    export const f = n => { const out = [], bag = { last: null }; const r = fill(out, bag, n, 1); return r + out.length + out[n - 1].s + bag.last[0] }`
  // (a module const's array, filled and then each record replaced, as data-forms' `renew` does)
  const held = `const ps = []
    export const g = n => { for (let i = 0; i < n; i++) ps.push({ i, s: 'k' + i }); for (let i = 0; i < n; i++) ps[i] = { i: ps[i].i + 1, s: ps[i].s + '!' }; return ps.length + ps[n - 1].i + ps[n - 1].s.length }`
  const want = oracle(src), { exports } = jz(src)
  for (const n of [7, 60000]) is(exports.f(n), want.f(n), `f(${n})`)
  // (under the switch every round walks the module's array whole: 2000 rounds)
  for (const n of [7, stressed() ? 2000 : 60000]) is(jz(held).exports.g(n), oracle(held).g(n), `g(${n})`)
  const rooted = [src, held].flatMap(s => siteLogs(compile(s, { wat: true }))), logged = siteLogs(compile(LIVE.dropped, { wat: true }))
  ok(rooted.length > 0 && rooted.every(log => log === 1), `every site of the named stores walks its roots alone (${rooted.join(' ')})`)
  ok(logged.includes(2), `the loop that stores into a record it took from a table walks from the log (${logged.join(' ')})`)
})

// A table's probe leaves the bucket and the hash it ended at in globals for the insert after it
// (collection/ordered.js genOrdFind): numbers, which no frame's release and no loop's walk takes for
// an escape (optimize/arena-rewind.js HEAP_GLOBALS). Counted as one, every lookup of a Map a reader
// of the log reached set the flag to zero, and the loop's compactions declined (bench mapint, mapobj).
test('compact: a Map lookup in a loop that walks from the log sets no flag to zero', () => {
  if (!counted()) return
  const src = `export const f = (n) => { const adj = new Map(); for (let i = 0; i < n; i++) { const a = i % 211, b = (i * 7) % 211; let la = adj.get(a); if (la === undefined) { la = []; adj.set(a, la) } la.push(b) } let s = 0; for (const [, l] of adj) s += l.length; return s }`
  is(jz(src).exports.f(20000), oracle(src).f(20000), 'f(20000)')
  const probes = String(compile(src, { optimize: 2, wat: true })).split('\n  (func ').filter(b => /^\$__(map|set)_find/.test(b))
  ok(probes.length > 0 && probes.every(b => !/\(global\.set \$__esc\s*\(i32\.const 0\)\)/.test(b)), `no probe sets the flag to zero (${probes.map(b => b.split(/\s/)[0]).join(' ')})`)
})

// A loop whose stores fill the escape log with receivers it made itself still walks: a receiver the
// full log could not take lies at or above its floor, where the walk reaches what it holds without
// the log (module/core/reach.js `$__root_lost`). The bench's mapobj `plan` logs more than 128 users'
// arrays in its first loop, and every walk after declined, the plan's memory kept to its return (68
// MB for 8). Its own source, run in a process of its own for the debug build's walk count.
test('compact: a loop whose full log lost only receivers above its floor still walks', () => {
  if (onKernel() || !counted()) return
  const bench = readFileSync(new URL('../bench/mapobj/mapobj.js', import.meta.url), 'utf8')
  const src = bench.slice(bench.indexOf('const N = 4096'), bench.indexOf('const checksum')) +
    '\nexport const f = () => { const modules = buildGraph(); let r = null; for (let i = 0; i < 8; i++) r = plan(modules); return r.copies + r.distinct + r.bytes + r.order.length }'
  const script = `import { jz } from ${JSON.stringify(new URL('./util.js', import.meta.url).href)}
const { exports, instance } = jz(${JSON.stringify(src)}, { optimize: 2 })
console.log(JSON.stringify([exports.f(), instance.exports.__g_runs.value]))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, JZ_DEBUG_GC: '1' }, encoding: 'utf8' })
  const [r, runs] = JSON.parse(out.trim().split('\n').pop())
  is(r, oracle(src).f(), 'plan answers')
  ok(runs > 0, `its loops walk (${runs} times)`)
})

test('compact: compactions amortize what they walk, not only what they keep above the floor', () => {
  if (!counted()) return
  // a module holding a large structure below the floor: every compaction
  // walks it (an old container may name a new value), so a compaction
  // comes once per twice its size of churn, not once per page
  const src = `let keep = []; for (let i = 0; i < 20000; i++) keep.push({ v: i, w: [i] })
    let st = { n: 0, tags: ['a'] }
    export const step = (i) => { st = { n: st.n + i, tags: [...st.tags, 't' + i].slice(-6) }; return st.n + st.tags.length + keep.length }`
  const want = oracle(src), { exports, memory } = jz(src)
  let last = 0, compactions = 0
  for (let i = 0; i < 4000; i++) { is(exports.step(i), want.step(i), `step(${i})`); if (memory.used < last) compactions++; last = memory.used }
  if (!stressed()) ok(compactions >= 1 && compactions <= 3, `4000 small steps beside 20000 kept objects compact a few times, not every page (${compactions})`)
})

// A loop's next walk waits on what its last one freed (module/core/compact.js
// `__gc_thresh`): a builder that pushes fresh records into an array older than
// the loop frees nothing, and walks once per eight times what it walked last,
// where a carried string replaced every pass is still walked as often as it
// churns. The counts are the debug build's (`JZ_DEBUG_GC=1` exports
// `__g_runs`), which reads the flag as the compiler loads: a process of its own.
test('compact: a loop that keeps what it makes walks less often than one that drops it', () => {
  // (not under the stress form: every round of the builder would walk all it holds, and it never ends)
  if (onKernel() || !counted() || stressed()) return
  const script = `import jz from ${JSON.stringify(new URL('../index.js', import.meta.url).href)}
const run = (src, n) => { const { exports, instance } = jz(src); const r = exports.f(n); return [r, instance.exports.__g_runs.value, instance.exports.__g_walked.value >>> 0] }
console.log(JSON.stringify({
  builder: run(${JSON.stringify(`export const f = n => { const a = []; for (let i = 0; i < n; i++) a.push({ x: i, y: [i, i + 1] }); return a.length + a[n - 1].y[1] }`)}, 400000),
  churn: run(${JSON.stringify(LOOPS.prefix)}, 20000),
}))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, JZ_DEBUG_GC: '1' }, encoding: 'utf8' })
  const { builder: [b, bRuns, bWords], churn: [c, cRuns] } = JSON.parse(out.trim().split('\n').pop())
  is(b, 800000, 'the builder answers')
  is(c, oracle(LOOPS.prefix).f(20000), 'the churning loop answers')
  // 400000 records and their arrays, 32 MB: walked at 2 MB, once more past twice
  // that walk (a first walk takes the loop for one that drops, module/core/compact.js
  // `__gc_thresh`), and once more past up to sixteen times the second, where twice
  // it gave four walks of 4.9 million words (3.9 million in three walks; 2.4 million
  // in two before a first walk took r = 1)
  ok(bRuns <= 3, `the builder walks ${bRuns} times`)
  ok(bWords < 4_000_000, `the builder walks ${bWords} words in all`)
  ok(cRuns >= 100, `the carried string is still walked as it churns (${cRuns} times)`)
})

// A loop entered again goes on at the window its last walk computed (a global
// of its site, optimize/loop-compact.js), not at the slack: a builder entered
// eight times by a loop of the program took its first walk at every entry
// that passed the slack, and backed off from it again (11 walks of 7.75 million
// words); now 5 of 6.03 million. A process of its own (`JZ_DEBUG_GC=1`).
test('compact: a builder entered again walks at the pace its last walk set', () => {
  if (onKernel() || !counted() || stressed()) return
  const src = `const keep = []
    const fill = (n) => { for (let i = 0; i < n; i++) keep.push({ x: i, y: [i, i + 1] }) }
    export const f = (n, k) => { for (let j = 0; j < k; j++) fill(n); return keep.length + keep[keep.length - 1].y[1] }`
  const script = `import jz from ${JSON.stringify(new URL('../index.js', import.meta.url).href)}
const { exports, instance } = jz(${JSON.stringify(src)})
console.log(JSON.stringify([exports.f(40000, 8), instance.exports.__g_runs.value]))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, JZ_DEBUG_GC: '1' }, encoding: 'utf8' })
  const [r, runs] = JSON.parse(out.trim().split('\n').pop())
  is(r, oracle(src).f(40000, 8), 'the builder answers')
  ok(runs <= 6, `eight entries of the builder walk ${runs} times`)
})

// What stood before a loop does not keep it from compacting (emit/control-flow.js loopState): it sets the
// flag and its log aside in a record as it opens (module/core/reach.js `__loop_open`), where no frame read
// it, where something handed to the host had it at zero, or a release of the loop around took it over
// (`taken`). Each loop here walks from the log, and what it found is back as it
// ends, by its test or by a throw.
const FILL = `const fill = (table, n, depth) => { if (depth > 0) return fill(table, n, depth - 1); let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; const o = table.get(i); if (o) { o.v = ['x' + i]; table.delete(i) } } return s.length }
  const table = (os) => { const t = new Map(); for (let i = 0; i < os.length; i++) t.set(i * 7, os[i]); return t }
  const records = (n) => { const os = []; for (let i = 0; i < n; i++) os.push({ v: null }); return os }
  const read = (os) => { let t = 0; for (const o of os) t += o.v === null ? 1 : o.v[0].length * 3; return t }`
const BEFORE = {
  nothing: `export const f = (n) => { const os = records(40); return fill(table(os), n, 1) + read(os) }`,
  handed: `export const f = (n) => { const os = records(40), o = { v: [n] }; keep(o); return fill(table(os), n, 1) + read(os) + o.v[0] }`,
  told: `const tell = (o, n) => { if (n > 3) keep(o); return o.v.length }
    export const f = (n) => { const os = records(40), l = tell({ v: [n] }, n); return fill(table(os), n, 1) + read(os) + l }`,
  taken: `const tell = (o, n) => { if (n > 3) keep(o); return o.v.length }
    const g = (n) => { let r = 0; for (let k = 0; k < 3; k++) { const os = []; for (let i = 0; i < 4000; i++) os.push([i]); r += os.length; if (k < 1) r += tell({ v: [n] }, n); if (k > 1) r += fill(table(records(40)), n, 1) } return r }
    export const f = (n) => { const q = [g(n)]; return q[0] }`,
  stores: `const kept = records(600)
    export const f = (n) => { const os = records(40); for (let i = 0; i < kept.length; i++) kept[i].v = ['k' + i + n]; const r = fill(table(os), n, 1) + read(os); return r + read(kept) }`,
  rounds: `export const f = (n) => { const os = records(40); let r = 0; for (let k = 0; k < 4; k++) { const t = table(os); r += fill(t, n, 1); const o = t.get(7 * 39); if (o) { o.v = ['y' + k]; t.delete(273) } r += t.size } return r + read(os) }`,
  thrown: `const late = (table, n) => { let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; const o = table.get(i); if (o) { o.v = ['x' + i]; table.delete(i) } if (i === 300) throw new Error('at ' + s.length) } return 0 }
    export const f = (n) => { const os = records(80); let r = 0; try { late(table(os), n) } catch (e) { r = e.message.length } return r + fill(table(os), n, 1) + read(os) }`,
}
test('compact: a loop that walks from the log sets aside what stood before it', () => {
  for (const [name, own] of Object.entries(BEFORE)) for (const optimize of levels(0, 1, 2, 'speed')) {
    const hands = own.includes('keep('), src = `${FILL}\n${own}`
    if (hands && onWasi()) continue
    const { exports, memory } = jz(hands ? `import { keep } from 'host'\n${src}` : src, hands ? { optimize, imports: { host: { keep: () => {} } } } : { optimize }), want = oracle(`const keep = () => {}\n${src}`)
    for (const n of [5, 400, 6000]) is(exports.f(n), want.f(n), `${name}: f(${n}) at ${optimize}`)
    // (its texts are 18 MB; a log full of older receivers than the loop's names none of these, and the loop keeps all)
    if (optimize !== 0 && optimize !== 1 && counted() && name !== 'stores') ok(memory.buffer.byteLength < 9 << 20, `${name}: ${memory.buffer.byteLength >> 20} MB at ${optimize}`)
  }
})

// A loop that ends soon opens nothing: walks up a list in a method called often, whose paths are garbage
// the loop around may take, leave the memory a build whose loops give nothing back leaves.
test('compact: a loop whose rounds make little keeps no record', () => {
  if (!counted()) return
  const src = `class Node { constructor() { this.up = this } find() { const path = []; let n = this; while (n !== n.up) { path.push(n); n = n.up } for (const p of path) p.up = n; return n } }
    const all = []
    export const f = (k) => { for (let i = 0; i < k; i++) { const n = new Node(); if (i % 5) n.up = all[i - 1]; all.push(n) } let s = 0; for (const n of all) s += all.indexOf(n.find()); return s }`
  const kept = [{}, { loopCompact: false, iterationRelease: false }].map(o => {
    const { exports, memory } = jz(src, { optimize: { level: 2, ...o } }), host = oracle(src)
    is(exports.f(500), host.f(500), 'f(500)')
    const used = memory.used
    is(exports.f(500), host.f(500), 'f(500) again')
    return memory.used - used
  })
  is(kept[0], kept[1], 'a call leaves what one of a build whose loops give nothing back does')
})

// A loop's walk empties nothing a frame around it reads: the log of what its
// escapes wrote into names addresses the move changed, and reads full after it,
// so the frame keeps all (module/core/compact.js `__gc_move`). Emptied, it read
// as nothing escaped: a loop of one round pushing a block past the slack into an
// array made at start walked as it left, after the push's escape, and the
// frame's walk of its escapes freed the block; a later call's memory overwrote it.
test('compact: a frame whose last escape came before a loop\'s last walk keeps what the walk kept', () => {
  const src = `const out = []
    export const main = (n) => { for (let r = 0; r < n; r++) { const b = new Float64Array(400000); b[7] = r + 1; out.push(b) } return out.length }
    export const churn = () => { let s = 0; for (let i = 0; i < 40; i++) { const t = new Float64Array(100000); t.fill(9); s += t[5] } return s }
    export const read = () => { let t = 0; for (let i = 0; i < out.length; i++) t += out[i][7]; return t }`
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const want = oracle(src), { exports: m } = jz(src, { optimize })
    for (let call = 1; call <= 4; call++) is([m.main(1), m.churn(), m.read()].join(), [want.main(1), want.churn(), want.read()].join(), `O${optimize}: call ${call}`)
  }
})

// A loop past its threshold on the round it leaves walks nothing there: what
// that round leaves is its result (optimize/loop-compact.js), and the loop
// around it walks what is garbage of it. An inner loop of one round, its
// result kept in a binding of the outer one (bench/decode-wav's `once`), had
// its site ahead of its own test and walked at every outer round.
test('compact: a loop past its threshold on the round it leaves does not walk there', () => {
  if (onKernel() || !counted()) return
  const src = `export const f = (n, reps, k) => { let out = null, s = 0; for (let i = 0; i < k; i++) { for (let r = 0; r < reps; r++) out = new Float64Array(n); out[1] = i; s += out[1] + out.length } return s }`
  const script = `import jz from ${JSON.stringify(new URL('../index.js', import.meta.url).href)}
const { exports, instance } = jz(${JSON.stringify(src)}), got = []
got.push(exports.f(400000, 1, 24))
const runs = instance.exports.__g_runs.value
for (const reps of [1, 2, 3]) got.push(exports.f(400000, reps, 9))
console.log(JSON.stringify([got, runs]))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, JZ_DEBUG_GC: '1' }, encoding: 'utf8' })
  const [got, runs] = JSON.parse(out.trim().split('\n').pop())
  const want = oracle(src)
  is(got.join(), [want.f(400000, 1, 24), ...[1, 2, 3].map(reps => want.f(400000, reps, 9))].join(), 'every call answers')
  // the outer loop's walks of the dropped outputs, about one in two rounds, not one at every outer round
  if (!stressed()) ok(runs < 24, `24 rounds of a one-round inner loop walk ${runs} times`)
})

// A walk clears the visited bits of the memory it reaches, not a bit per word
// of the heap's span (module/core/compact.js `__gc_begin`, `__gc_seen`): 32 MB
// of a typed array dropped before the loop lies below its floor, unreached, and
// each of the loop's 1,672 walks of its carried string cleared a bit per word of
// the 35 MB span and its region's bits, 607 KB; now 55 KB. The counts are the
// debug build's (`JZ_DEBUG_GC=1` exports `__g_cleared`, `__g_top`): a process
// of its own.
test('compact: a walk clears the scratch of what it walks, not of the heap below its floor', () => {
  if (onKernel() || !counted() || stressed()) return
  const src = `export const f = (n) => { let junk = new Float64Array(4000000); junk[1] = n; const t = junk[1]; junk = null; let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; return s.length + t }`
  const script = `import jz from ${JSON.stringify(new URL('../index.js', import.meta.url).href)}
const { exports, instance } = jz(${JSON.stringify(src)})
const r = exports.f(60000)
console.log(JSON.stringify([r, instance.exports.__g_runs.value, instance.exports.__g_cleared.value >>> 0, instance.exports.__g_top.value >>> 0]))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, JZ_DEBUG_GC: '1' }, encoding: 'utf8' })
  const [r, runs, cleared, top] = JSON.parse(out.trim().split('\n').pop())
  is(r, oracle(src).f(60000), 'the loop answers')
  ok(runs >= 2, `the loop walks (${runs} times)`)
  // the bits of what a walk reaches, under a quarter of a bit per word of the span
  ok(cleared / runs < top / 64 / 4, `a walk clears ${Math.round(cleared / runs / 1024)} KB of a ${Math.round(top / 1048576)} MB span`)
})

// A walk that sees less above its floor than twice what it reached is no measure
// of what its loop drops (module/core/compact.js `__gc_thresh`): the site keeps
// the yield it had. A round's output kept beside older data larger than it, the
// first walk of the loop around freed none of it, took the loop for a builder
// and waited eight times as long (bench/decode-wav's timed loop: 90 MB a main).
test('compact: a first walk that sees one round beside older data keeps walking as a loop that drops', () => {
  const src = `const keep = new Float64Array(600000)
    export const f = (n) => { let out = null; const once = (k) => { for (let r = 0; r < k; r++) out = new Float64Array(400000) }; let s = 0; for (let i = 0; i < n; i++) { once(1); out[1] = i; s += out[1] } return s + keep.length }`
  for (const optimize of levels(2, 'speed')) {
    const { exports, memory } = jz(src, { optimize })
    is(exports.f(30), oracle(src).f(30), `${optimize}: 30 rounds answer`)
    ok(memory.buffer.byteLength <= 64 << 20, `${optimize}: 30 rounds of 3.2 MB stay within 64 MB (${memory.buffer.byteLength >> 20} MB)`)
  }
})

// A later loop's floor never moves: what an earlier loop of the same function
// made after its last walk stays below it for the rest of the call.
test('compact: a loop that drops what it makes leaves no garbage below the loop after it', () => {
  if (onKernel()) return
  const src = `import { at } from 'host'
    const make = (i, r) => 'item ' + i + ' of round ' + r + ' ' + 'x'.repeat(40 + (i & 31))
    export let f = (rounds) => {
      const out = []
      at(0)
      for (let r = 0; r < rounds; r++) { for (let i = 0; i < 8000; i++) out[i] = make(i, r) }
      at(1)
      for (let r = 0; r < rounds; r++) { for (let i = 0; i < 8000; i++) out[i] = make(i, r + 1) }
      return out[7999].length
    }`
  for (const optimize of levels(2, 'speed')) {
    const left = (rounds) => {
      let inst
      const h = []
      inst = instantiate(compile(src, { optimize, imports: { host: { at: { params: 1 } } } }),
        { imports: { host: { at: () => h.push(inst.instance.exports.__jz_heap.value >>> 0) } } })
      is(inst.exports.f(rounds), 'item 7999 of round '.length + String(rounds).length + 1 + 40 + 31, `${optimize}: ${rounds} rounds answer`)
      return h[1] - h[0]
    }
    // two rounds stay under the first walk's slack: one round's strings live, the other's gone
    const live = left(2)
    for (const rounds of [3, 4, 6]) {
      const kept = left(rounds)
      ok(kept < live * 1.2, `${optimize}: ${rounds} rounds leave ${(kept / 1048576).toFixed(2)} MB below the second loop, one round's ${(live / 1048576).toFixed(2)} MB live`)
    }
  }
})

test('compact: dynamic properties on a static literal, replaced call after call, at every level', () => {
  const src = `const cfg = { a: 1 }; export const step = (i) => { cfg['p' + (i % 5)] = [i]; let s = 0; for (const k in cfg) s += cfg[k].length ?? cfg[k]; return s }`
  for (const level of levels(0, 1, 2, 3)) {
    const want = oracle(src), { exports } = jz(src, { optimize: { level } })
    for (let i = 0; i < 3000; i++) { const got = exports.step(i), ref = want.step(i); if (got !== ref) { is(got, ref, `O${level} step(${i})`); break } }
    ok(true, `O${level}: 3000 steps agree`)
  }
})

// A module's array literal of constants lies in the static data (module/array.js
// arrayLiteral) and stays writable: what a call stores into it, and the stub
// a growth leaves there, are the walk's to reach (module/core/compact.js). The
// walk skipped the static data: a stored value was freed (a read gave
// 1.06e-307 for 5) and a stub there was listed past the visited bitmap (a
// trap), at levels 2, 3 and speed, in 1.0.3 too. Each program keeps a little
// in a module binding at every call, so the host compacts within the calls.
const STATIC = {
  store: [`const arr = [1, 2]
    export const put = (k, i) => { arr[0] = { v: i }; return 0 }
    export const read = () => arr[0].v + ':' + arr.length`],
  'a store through a receiver of unknown kind': [`const arr = [1, 2], o = { a: 1 }
    export const put = (k, i) => { const r = k ? arr : o; r[0] = { v: i, s: 'made ' + i }; return 0 }
    export const read = () => arr[0].v + ':' + arr[0].s`],
  'a push through a receiver of unknown kind': [`const bag = { n: 0, push(x) { this.n += x; return this.n } }, arr = [1]
    export const put = (k, i) => { const r = k ? arr : bag; r.push({ v: i }); return 0 }
    export const read = () => arr[arr.length - 1].v + ':' + arr.length`],
  'a splice that grows it': [`const arr = [21, 22]
    export const put = (k, i) => { arr.splice(1, 0, [i], 'made ' + i); return 0 }
    export const read = () => arr[1][0] + ':' + arr[2] + ':' + arr.length`],
  // an object of the static data (its field never written) naming an array grown, then shifted, at start:
  // the walk now reaches the chain from the object, its last stub the base record (fix 4's rule)
  'an object of constants naming an array grown then shifted at start': [`const oa = { k: 1, a: ['p', 12, 'r', 14] }
    oa.a[oa.a.length] = 'yz'
    while (oa.a.length > 1) oa.a.shift()
    export const put = (k, i) => { for (let j = 0; j < 5; j++) oa.a.push(i); oa.a.push(oa.a.shift()); return 0 }
    export const read = () => oa.a.join() + ':' + oa.k`],
  'an array of arrays': [`const rows = [[1, 2], [3, 4]]
    export const put = (k, i) => { rows[1][0] = { v: i }; rows[0].push([i, i]); return 0 }
    export const read = () => rows[1][0].v + ':' + rows[0][rows[0].length - 1][1] + ':' + rows[0].length`],
  // an object of constants is laid out on the heap once a property may be written: no sidecar lands in the static data
  'an object literal given properties through a receiver of unknown kind': [`const cfg = { a: 1, b: 2 }, other = [0]
    export const put = (k, i) => { const r = k ? cfg : other; r['x' + i] = { v: i }; r.tag = 'made ' + i; return 0 }
    export const read = () => cfg['x5'].v + ':' + cfg.tag + ':' + Object.keys(cfg).length`],
  'a typed array of literal length given a named property': [`const buf = new Float64Array(4)
    export const put = (k, i) => { buf.tag = { v: i }; buf.name = 'n' + i; buf[1] = i; return 0 }
    export const read = () => buf.tag.v + ':' + buf.name + ':' + buf[1]`],
  // runtime layouts of the JSON parser, in the schema table's reserve (static data), name key arrays of the heap
  'the schema table\'s reserve': [`let kept = []
    export const put = (k, i) => { kept.push(JSON.parse('{"key' + i + '": ' + i + ', "n": [' + i + ']}')); return 0 }
    export const read = () => kept.map(o => Object.keys(o).join('/') + '=' + o.n[0]).join(',')`],
}
test('compact: what a call stores into the static data, and a stub it leaves there, survive the compactions after it', () => {
  const churn = `\n    let keep = []
    export const step = (i) => { keep = [...keep, 'item ' + i + ' ' + 'x'.repeat(200)].slice(-20); return keep.length }`
  for (const [name, [body]] of Object.entries(STATIC)) {
    const src = body + churn
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
      const { exports: m } = jz(src, { optimize }), want = oracle(src)
      for (const x of [m, want]) { x.put(1, 5); for (let i = 0; i < 400; i++) x.step(i) }
      is(m.read(), want.read(), `${name}, ${optimize}`)
    }
  }
})

// A closure's loops compact as a function's do: a pipeline runs its phases
// and passes in callbacks, and their loops are where a compile's memory goes.
const CLOSURE_LOOPS = {
  thunk: `const t = (name, fn) => fn(); export const f = n => { let out = 0; t('a', () => { let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; out += s.length }); return out }`,
  module: `let out = 0; const t = (name, fn) => fn(); const run = (n) => t('a', () => { const arr = []; for (let i = 0; i < n; i++) { arr.push([i]); out += arr.length } }); export const f = n => { run(n); return out }`,
  direct: `export const f = n => { let out = 0; const g = k => { let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; out += s.length * k }; g(1); g(2); return out }`,
}

test('compact: a loop in a closure compacts what it keeps', () => {
  if (!counted()) return
  for (const [name, src] of Object.entries(CLOSURE_LOOPS)) {
    ok((compile(src, { wat: true }).match(/call \$__gc_begin/g) ?? []).length > 0, `${name}: the closure's loop has a site`)
    const want = oracle(src), { exports, memory } = jz(src)
    for (const n of [7, 60000]) is(exports.f(n), want.f(n), `${name} f(${n})`)
    ok(memory.buffer.byteLength <= 64 * 1024 * 1024, `${name}: 60000 iterations stay within 64 MB (${memory.buffer.byteLength >> 10} KB)`)
  }
})

test('compact: a stub log too small for the call declines compaction, never corrupts', () => {
  if (!counted()) return
  // two containers older than the loop grow past a one-entry log: the loop
  // stops compacting for the call and the caller's aliases stay right
  const src = `const g = (log, m, n) => { let s = ''; for (let i = 0; i < n; i++) { s = (i % 10) + s; if (i % 500 == 0) { log.push({ i }); m.set('k' + i, i) } } return s.length }
    export const f = n => { const log = [], m = new Map(); const r = g(log, m, n); let t = 0; for (const e of log) t += e.i; for (const [k, v] of m) t += v + k.length; return r + t + log.length + m.size }`
  const want = oracle(src)
  const small = jz(src, { optimize: { compactStubs: 1 } }), wide = jz(src, { optimize: { compactStubs: 1024 } })
  for (const n of [7, 20000]) { is(small.exports.f(n), want.f(n), `compactStubs 1: f(${n})`); is(wide.exports.f(n), want.f(n), `default log: f(${n})`) }
  ok(small.memory.buffer.byteLength >= wide.memory.buffer.byteLength, `the declined loop kept more (${small.memory.buffer.byteLength >> 20} vs ${wide.memory.buffer.byteLength >> 20} MB)`)
})

// A compaction closes the stub log up over the entries its move left dead (a
// stub at or above its floor, a chain ending in a block it freed). Kept whole,
// the log filled with the stubs of every temporary the loop's arrays left as
// they grew, about ten thousand a window here, and the first stub of `keep`,
// older than the loop, found it full: the loop declined every compaction after
// it, from the sixth window on, and peaked at 204 MB.
test('compact: a compaction drops the stubs its move left dead from the log, and the loop keeps compacting', () => {
  if (!counted()) return
  const src = `export const f = (n) => {
      const keep = []
      let t = 0
      for (let i = 0; i < n; i++) {
        const a = [], b = []
        for (let j = 0; j < 20; j++) { a.push(j); b.push(i) }
        t += a[19] + b[0]
        if (i % 20000 == 0) keep.push(i)
      }
      return t + keep.length + keep[keep.length - 1]
    }`
  const want = oracle(src), { exports, memory } = jz(src)
  is(exports.f(200000), want.f(200000), 'f(200000)')
  ok(memory.buffer.byteLength <= 16 * 1024 * 1024, `200000 rounds stay within 16 MB (${memory.buffer.byteLength >> 10} KB)`)
})

// A log too small for a window loses stubs, and a compaction whose floor lies
// above one it lost declines (`__gc_begin`); one whose floor lies at or below
// every lost stub needs none of them and makes the log whole again. Here the
// inner loop's walks decline, each round's array older than it, and the outer
// loop's walk, below every round, runs: the log full from the first round
// declined every compaction of the call and kept 64 MB.
test('compact: a full stub log declines a compaction above a stub it lost, not every one after', () => {
  if (!counted()) return
  const src = `let state = []
    const work = (n) => { state = []; for (let i = 0; i < n; i++) state.push([i, i + 1]); return state.length }
    export const f = (rounds) => { let t = 0; for (let r = 0; r < rounds; r++) t += work(4000) + state[r % 4000][1]; return t }`
  const want = oracle(src), { exports, memory } = jz(src, { optimize: { compactStubs: 4, compactSlack: 1 << 20 } })
  is(exports.f(300), want.f(300), 'f(300)')
  ok(memory.buffer.byteLength <= 16 * 1024 * 1024, `300 rounds through a log of four stay within 16 MB (${memory.buffer.byteLength >> 10} KB)`)
})

// A stub whose chain ends below the floor stays logged though the walk did not
// reach its block: a frame outside the site may hold the block (grow's `p`,
// rebound to the new storage as it grew) and another the stub (f's `x`, the
// array's first address). churn's walks see neither; grow's next walk reaches
// the block through `p`, moves it, and must rewrite the stub `x` reads through.
// Recursion keeps the three frames apart.
test('compact: a stub whose chain ends below the floor stays logged, reached or not', () => {
  if (!counted()) return
  const src = `const churn = (n, d) => { if (d > 0) return churn(n, d - 1); let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; return s.length }
    const grow = (p, rounds, n, d) => { if (d > 0) return grow(p, rounds, n, d - 1); let t = 0; for (let r = 0; r < rounds; r++) { for (let k = 0; k < 50; k++) p.push(r * 50 + k); t += churn(n, 1) } return t }
    export const f = (n) => { const x = [1]; const t = grow(x, 6, n, 1); let s = 0; for (const v of x) s += v; return s + t + x.length }`
  const want = oracle(src)
  for (const optimize of levels(2, 'speed')) {
    const { exports } = jz(src, { optimize })
    for (const n of [7, 60000]) is(exports.f(n), want.f(n), `${optimize}: f(${n})`)
  }
})

// A logged stub below the floor whose forward is another stub there keeps
// forwarding to it: f's `a` (`b` after it, so its first growth leaves a stub)
// grows in fill's first loop into a block below the second loop's floor, which
// grows it again, and the last stub of the chain below the floor is the one
// whose forward moves (`__gc_mark`). Rewritten past it, the first stub's
// forward left the box the log keeps for it; the next walk took it for a stub
// a rewind reused and dropped it, and f read its array where a later move had
// freed it (iteration-release.js's nested released loops showed it under the stress form).
test('compact: a logged stub forwarding to another below the floor keeps its chain', () => {
  if (!counted()) return
  const src = `const fill = (a, n) => {
      for (let i = 0; i < n; i++) a.push(i)
      for (let i = 0; i < 3 * n; i++) a.push([i])
    }
    export const f = (n) => { const a = [], b = [n]; fill(a, n); let s = 0; for (let i = n; i < a.length; i++) s = (s + a[i][0]) | 0; return s + a.length + b[0] }`
  const want = oracle(src)
  for (const optimize of levels(2, 'speed')) {
    const { exports } = jz(src, { optimize })
    // (a hundred thousand: where the default slack's walks fall for the fault to show without the stress form)
    for (const n of stressed() ? [10, 3000] : [10, 100000]) is(exports.f(n), want.f(n), `${optimize}: f(${n})`)
  }
})

test('compact: a loop compacts before the memory\'s cap, not only at its amortized trigger', () => {
  // (not under the stress form: 500,000 rounds keeping an array each would each walk all the rounds before, and never end)
  if (!counted() || stressed()) return
  // 20 MB kept beside the loop: the amortizing trigger (twice the walk plus
  // the slack above the mark) would land at a 64 MB cap; under pressure the
  // loop compacts once an eighth of the walk and the slack have gone by
  const src = `export const f = n => { const keep = []; for (let i = 0; i < 500000; i++) keep.push([i]); let s = ''; for (let i = 0; i < n; i++) s = (i % 10) + s; return s.length + keep.length }`
  const want = oracle(src), { exports, memory } = jz(src, { memory: { initial: 2, maximum: 1024 } })
  is(exports.f(40000), want.f(40000), 'f(40000) under a 64 MB cap')
  ok(memory.buffer.byteLength <= 64 * 1024 * 1024, `the memory stayed within its cap (${memory.buffer.byteLength >> 20} MB)`)
})

test('compact: durable arrays below and above the stub log\'s table heal at a reset', () => {
  if (!counted()) return
  // the stub log's table is the first thing the start makes: a static
  // literal lies below it, an array the start builds above; the durable
  // bitmaps skip the table's addresses, so both log their first write of a
  // round and reset to what they held
  const src = `const lit = [3, 5]; const built = []; for (let i = 0; i < 4; i++) built.push(i * 10)
    export const write = (i) => { lit[0] = i; built[1] = i; let s = ''; for (let k = 0; k < 2000; k++) s = (k % 10) + s; return lit[0] + built[1] + s.length }
    export const read = () => lit[0] + lit[1] + built[0] + built[1] + built.length`
  const want = oracle(src), { exports, memory } = jz(src)
  is(exports.read(), want.read(), 'as started')
  for (const i of [7, 9]) is(exports.write(i), want.write(i), `write(${i})`)
  is(exports.read(), 9 + 5 + 0 + 9 + 4, 'after the writes')
  memory.reset()
  is(exports.read(), 3 + 5 + 0 + 10 + 4, 'a reset heals both durable arrays')
})

// An element store into an array made at init asks the durable bitmap inline
// whether the round saved the array already (module/collection/durable.js
// durableArrSnapNode); the snapshot sets the bit (core/durable-log.js). With
// the stub log's table at the start, the snapshot skipped the table's
// addresses and the inline test did not: it read the bit of an array a table
// away, or past the bitmap's end, and an array that bit called saved kept the
// round's write through the reset. Every reader now takes a bit's cell by one
// rule, the table skipped (collection/durable.js seenCellWat). Arrays a
// table's span apart, written from the last down and from the first up, all
// reset.
test('compact: an element store asks the bit the snapshot sets, past the stub log\'s table', () => {
  if (!counted()) return
  const src = `const arrs = []
    const mk = (k) => arrs.push([k, k])
    for (let k = 0; k < 3000; k++) mk(k)
    export const churn = (m) => { let s = ''; for (let i = 0; i < m; i++) s = s + 'x'; return s.length }
    export const touch = (down) => {
      if (down) for (let k = arrs.length - 1; k >= 0; k--) arrs[k][0] = -1
      else for (let k = 0; k < arrs.length; k++) arrs[k][0] = -1
      return arrs.length
    }
    export const kept = () => { let bad = 0; for (let k = 0; k < arrs.length; k++) if (arrs[k][0] !== k) bad++; return bad }`
  for (const level of levels(2, 3)) {
    // a table of 1024 stubs (16 KB): three thousand arrays span several of it
    const { exports: e, memory } = jz(src, { optimize: { level, compactStubs: 1024 } })
    e.churn(10)
    for (const down of [1, 0]) {
      is(e.touch(down), 3000, `O${level}: every array written, ${down ? 'from the last down' : 'from the first up'}`)
      memory.reset()
      is(e.kept(), 0, `O${level}: the reset returns every array, ${down ? 'from the last down' : 'from the first up'}`)
    }
  }
})

test('compact: a reset after compactions returns the module to its start', () => {
  const src = `let st = { n: 0, tags: ['a'] }; const start = { n: 0 }
    export const step = (i) => { st = { n: st.n + i, tags: [...st.tags, 't' + i].slice(-6) }; return st.n + st.tags.length + start.n }`
  const want = oracle(src), { exports, memory } = jz(src)
  let last = 0, compactions = 0
  for (let i = 0; i < 2500; i++) { is(exports.step(i), want.step(i), `step(${i})`); if (memory.used < last) compactions++; last = memory.used }
  if (counted() && !stressed()) ok(compactions >= 1, `compacted (${compactions})`)
  memory.reset()
  is(memory.used, 0, 'nothing kept after a reset')
  const fresh = oracle(src)
  for (let i = 0; i < 2500; i++) is(exports.step(i), fresh.step(i), `after reset step(${i})`)
})

// A closure's named properties, and a shifted array's, live in one table keyed
// by the object's address (module/collection.js `__dyn_props`), which no walk
// reads as a pointer.
test('compact: named properties kept by address follow their objects across the compactions between calls', () => {
  if (!counted()) return
  const src = `let kept = []
    export const step = (i) => {
      let hits = 0
      const f = () => { hits++; return i + hits - hits }
      f.tag = 'f' + i
      const l = [-1, i, i + 1]
      l.shift()
      l.label = 'l' + i
      // emptied to no capacity, garbage right after it
      const z = [i]
      z.shift()
      const junk = [i, i + 1]
      if (junk.length > 2) kept.push(junk)
      z.label = 'z' + i
      kept.push(f)
      kept.push(l)
      kept.push(z)
      kept.push(new Array(24).fill(i))
      if (kept.length > 160) kept = kept.slice(80)
      const g = () => i, m = [0, i]
      m.shift()
      let bad = (g.tag === undefined ? 0 : 1) + (m.label === undefined ? 0 : 1)
      for (let k = 0; k < kept.length; k += 4) {
        const j = kept[k + 3][0]
        if (kept[k].tag !== 'f' + j || kept[k]() !== j) bad++
        if (kept[k + 1].label !== 'l' + j || kept[k + 1][0] !== j) bad++
        if (kept[k + 2].label !== 'z' + j || kept[k + 2].length !== 0) bad++
      }
      return bad
    }`
  for (const level of levels(2, 3)) {
    const { exports, memory } = jz(src, { optimize: level })
    for (let round = 0; round < 2; round++) {
      let last = 0, compactions = 0, bad = 0
      for (let i = 0; i < 2000; i++) { bad += exports.step(i); if (memory.used < last) compactions++; last = memory.used }
      ok(compactions >= 1, `O${level}, round ${round}: compacted (${compactions})`)
      is(bad, 0, `O${level}, round ${round}: every property where its object now stands, none on another`)
      memory.reset()
    }
  }
})

// A table the module's start built (properties given at init) lies below the
// reset mark, and a reset heals the round's entries in it by their slots'
// addresses: the move's rekey carries each logged address to its entry's new
// slot, so the reset drops the round's entries and keeps the init ones.
test('compact: a props table built at init heals at a reset after compactions rekeyed it', () => {
  if (!counted()) return
  const src = `const bases = []
    const mk = (k) => { const b = () => k; b.kind = 'base' + k; return b }
    for (let k = 0; k < 300; k++) bases.push(mk(k))
    let kept = [], junk = []
    export const step = (i) => {
      junk.push(new Array(24).fill(i))
      if (junk.length > 60) junk = junk.slice(30)
      if (i % 50 === 0) {
        const f = () => i
        f.tag = 'f' + i
        const l = [-1, i, i + 1]
        l.shift()
        l.label = 'l' + i
        kept.push(f)
        kept.push(l)
        if (kept.length > 20) kept = kept.slice(10)
      }
      const g = () => i, m = [0, i]
      m.shift()
      let bad = (g.tag === undefined ? 0 : 1) + (m.label === undefined ? 0 : 1)
      for (let k = 0; k < kept.length; k += 2) {
        const j = kept[k]()
        if (kept[k].tag !== 'f' + j) bad++
        if (kept[k + 1].label !== 'l' + j || kept[k + 1][0] !== j) bad++
      }
      for (let k = 0; k < bases.length; k++) if (bases[k].kind !== 'base' + k) bad++
      return bad
    }`
  for (const level of levels(2, 3)) {
    const { exports, memory } = jz(src, { optimize: level })
    for (let round = 0; round < 3; round++) {
      let last = 0, compactions = 0, bad = 0
      for (let i = 0; i < 2000; i++) { bad += exports.step(i); if (memory.used < last) compactions++; last = memory.used }
      ok(compactions >= 1, `O${level}, round ${round}: compacted (${compactions})`)
      is(bad, 0, `O${level}, round ${round}: the init properties kept, the round's where their objects stand`)
      memory.reset()
    }
  }
})

// A Map and a Set built at init lie below the reset mark; a round saves each
// whole before its first write, and the reset puts the saved words back
// (core/durable-log.js `__durable_tbl_snap`).
test('compact: collections built at init and keyed by objects heal at a reset after compactions rehashed them', () => {
  if (!counted()) return
  const src = (every, until) => `const byKey = new Map(), seen = new Set()
    const base = [0]
    byKey.set(base, 'base'); seen.add(base)
    const fill = (k) => { const o = [k]; byKey.set(o, k); seen.add(o) }
    for (let k = 0; k < 40; k++) fill(k)
    let junk = []
    export const step = (i) => {
      junk.push(new Array(24).fill(i))
      if (junk.length > 60) junk = junk.slice(30)
      if (i % ${every} === 0 && i < ${until}) { const o = [i]; byKey.set(o, 'r' + i); seen.add(o) }
      return byKey.size + seen.size + (byKey.get(base) === 'base' ? 0 : 1000) + (seen.has(base) ? 0 : 1000)
    }
    export const count = () => { let n = 0; for (const [k] of byKey) n += Array.isArray(k) ? 1 : 1000; for (const k of seen) n += Array.isArray(k) ? 1 : 1000; return n }`
  for (const [every, until, name] of [[400, 2000, 'in place'], [50, 1000, 'grown']]) for (const level of levels(2, 3)) {
    const { exports, memory } = jz(src(every, until), { optimize: level })
    const added = 2 * Math.ceil(until / every)
    for (let round = 0; round < 3; round++) {
      let last = 0, compactions = 0, r = 0
      for (let i = 0; i < 2000; i++) { r = exports.step(i); if (memory.used < last) compactions++; last = memory.used }
      ok(compactions >= 1, `${name}, O${level}, round ${round}: compacted (${compactions})`)
      is(r, 82 + added, `${name}, O${level}, round ${round}: the round's entries`)
      memory.reset()
      is(exports.count(), 82, `${name}, O${level}, round ${round}: the reset keeps the init entries alone`)
    }
  }
})

// A Map that grew at init is a chain of stubs below the reset mark, the pointer
// the module holds its first.
test('compact: a collection that grew at init heals at a reset after a compaction moved what the round grew', () => {
  if (!counted()) return
  const src = `const list = [], byName = new Map()
    const fill = (k) => { list.push(k); byName.set('n' + k, k) }
    for (let k = 0; k < 40; k++) fill(k)
    let junk = []
    export const step = (i) => {
      junk.push(new Array(24).fill(i))
      if (junk.length > 60) junk = junk.slice(30)
      if (i % 50 === 0 && i < 1500) { list.push(i); byName.set('r' + i, i) }
      return list.length + byName.size
    }
    export const sum = () => { let s = 0; for (const v of list) s += v; let m = 0; for (const [, v] of byName) m += v; return [list.length, s, byName.size, m].join() }`
  for (const level of levels(2, 3)) {
    const { exports, memory } = jz(src, { optimize: level })
    for (let round = 0; round < 3; round++) {
      let last = 0, compactions = 0
      for (let i = 0; i < 2000; i++) { exports.step(i); if (memory.used < last) compactions++; last = memory.used }
      ok(compactions >= 1, `O${level}, round ${round}: compacted (${compactions})`)
      is(exports.sum(), '70,22530,70,22530', `O${level}, round ${round}: the round's entries`)
      memory.reset()
      is(exports.sum(), '40,780,40,780', `O${level}, round ${round}: the reset reads the init entries again`)
    }
  }
})

// A dictionary that grew at init is such a chain too, saved whole at its round's
// first write (core/durable-log.js `__durable_tbl_snap`) with no relocation log
// linked: the move rewrites the last stub's forward, which the reset heals, not
// the first's (module/core/compact.js `__gc_mark`), or the module reads the
// round's table after the reset.
test('compact: a dictionary that grew at init heals at a reset after a compaction moved what the round grew', () => {
  if (!counted()) return
  const src = `const dict = {}
    for (let k = 0; k < 40; k++) dict['n' + k] = k
    let junk = []
    export const step = (i) => {
      junk.push(new Array(24).fill(i))
      if (junk.length > 60) junk = junk.slice(30)
      if (i % 50 === 0 && i < 1500) dict['r' + i] = i
      return Object.keys(dict).length
    }
    export const sum = () => { let n = 0, s = 0; for (const k in dict) { n++; s += dict[k] } return [n, s].join() }`
  for (const level of levels(2, 3)) {
    const { exports, memory } = jz(src, { optimize: level })
    for (let round = 0; round < 3; round++) {
      let last = 0, compactions = 0
      for (let i = 0; i < 2000; i++) { exports.step(i); if (memory.used < last) compactions++; last = memory.used }
      ok(compactions >= 1, `O${level}, round ${round}: compacted (${compactions})`)
      is(exports.sum(), '70,22530', `O${level}, round ${round}: the round's entries`)
      memory.reset()
      is(exports.sum(), '40,780', `O${level}, round ${round}: the reset reads the init entries again`)
    }
  }
})

// A listed stub's forward is rewritten to the handle its target leads to, not
// its own (module/core/compact.js `__gc_update`): a shifted array's base record
// is a stub and its own handle. An array the start grew, then shifted, left its
// handle a stub forwarding to the base record of the block it grew into, and a
// walk that listed the record rewrote its forward to itself: the next access
// chased it forever, at levels 2, 3 and speed, in 1.0.3 too. In a worker the
// test stops at a limit, so a hang fails here.
test('compact: an array grown then shifted at init survives the compactions after it', () => {
  if (!counted() || onKernel()) return
  const src = `const oa = { k: 1, a: ['p', 12, 'r', 14, 't', 16, 'v'] }
    oa.k = 2
    oa.a[oa.a.length] = 'yz'
    while (oa.a.length > 1) oa.a.shift()
    export const g = () => { for (let i = 0; i < 5; i++) oa.a.push(2.5); oa.a.push(oa.a.shift()); return oa.a.length + oa.k }
    export const read = () => oa.a.join()
    let keep = []
    export const step = (i) => { keep = [...keep, 'item ' + i + ' ' + 'x'.repeat(200)].slice(-20); return keep.length }`
  const run = [['g', []], ...Array.from({ length: 400 }, (_, i) => ['step', [i]]), ['g', []], ['g', []], ['read', []]]
  const want = oracle(src), expect = run.map(([name, args]) => String(want[name](...args)))
  for (const optimize of levels(2, 3, 'speed')) {
    const out = bounded({ src, optimize, runs: [run] }, 60000)
    if (out.hung) { ok(false, `${optimize}: no answer in 60 s, at call ${out.hung[1]}`); continue }
    is(out.results[0].slice(-4).join(' '), expect.slice(-4).join(' '), `${optimize}: the array after the compactions`)
  }
})

// A grown array whose named properties went to the global table holds [-1, -1]
// in its header's props word (module/array.js DYN_PROPS_GLOBAL_SENTINEL); a
// shifted array's mark is [base, -1]. Read by its high word alone, the walk took
// the first for the second (`__gc_canon`), the growth stub for a base record,
// and left the stub naming the block's old place as the block moved: the array
// read empty or another block's words after the next compaction, at levels 2,
// 3 and speed, in 1.0.3 too.
test('compact: an array given named properties and grown keeps them across the compactions after it', () => {
  const src = `const O = { t: 1, a: [] }
    export const c = (k, v) => { O.a[k] = v; return O.a.length }
    export const ks = () => Object.keys(O.a).map(k => k + '=' + O.a[k]).join('|') + '/' + O.a.length
    let keep = []
    export const step = (i) => { keep = [...keep, 'item ' + i + ' ' + 'x'.repeat(200)].slice(-20); return keep.length }`
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const { exports: m } = jz(src, { optimize }), want = oracle(src)
    for (const x of [m, want]) { for (const [k, v] of [[-1, 0], [7, 1], [-3, 1], [-5, 2]]) x.c(k, v); for (let i = 0; i < 400; i++) x.step(i) }
    is(m.ks(), want.ks(), `${optimize}: the array and its properties after the compactions`)
    m.c(4294967295, 3); want.c(4294967295, 3)
    is(m.ks(), want.ks(), `${optimize}: and a property more`)
  }
})

// A phase checkpoint that declines (scripts/self.js checkpointPhase: the phase
// wrote into storage older than itself) compacts the phase's memory
// (module/core.js `__gc_phase`): what the phase filed into module state, what
// its closure captured and its result survive with their identities, the
// scratch it dropped goes, and the frames around it, which read the escape
// log, keep the survivors: a compaction within a call leaves the log full,
// not empty (an empty log reads as nothing escaped, and a frame would release
// what the move kept).
test('compact: a phase that wrote into older storage keeps what it made reachable and no more', () => {
  if (!counted()) return
  const src = (compact) => `const filed = new Map(), byKey = new Map(), owners = []
    let last = null
    const phase = (run) => {
      const mark = __park_mark(), esave = __park_enter(), lsave = __park_low_enter(), bsave = __park_base_enter(mark)
      const out = run()
      let kept = out
      ${compact ? 'if (!__park_safe(mark)) kept = __gc_phase(mark, out, run)' : ''}
      __park_end(esave, bsave, lsave)
      return kept
    }
    export const main = (n) => {
      const before = __heap_mark(), seen = { hits: [] }
      const res = phase(() => {
        const scratch = []
        for (let i = 0; i < n; i++) {
          scratch.push(new Array(24).fill(i), 'tmp' + i)
          const rec = { v: i, list: [i * 2], name: 'k' + i }
          filed.set(rec.name, rec)
          if (i % 5 === 0) byKey.set(rec, i)
          if (i % 7 === 0) owners.push(rec)
          if (i % 11 === 0) seen.hits.push([i])
          last = rec
        }
        return { n: scratch.length, first: filed.get('k0') }
      })
      const grew = __heap_mark() - before
      let s = 0
      for (const [k, o] of filed) s += o.v + o.list[0] + (o.name === k ? 1 : 0)
      for (const [o, i] of byKey) s += o.v === i ? 1 : 0
      for (const o of owners) s += o.list[0]
      for (const h of seen.hits) s += h[0]
      return [res.n, res.first.v, last.v, s, grew]
    }`
  // the sum `main` computes after its `call`-th run: the filed records are replaced, byKey and owners keep every run's
  const n = 3000
  const expect = (call) => {
    let s = 0
    for (let i = 0; i < n; i++) { s += 3 * i + 1; if (i % 5 === 0) s += call; if (i % 7 === 0) s += 2 * i * call; if (i % 11 === 0) s += i }
    return [2 * n, 0, n - 1, s].join()
  }
  for (const level of levels(2, 3)) {
    const off = jz(src(false), { optimize: level }).exports, on = jz(src(true), { optimize: level }).exports
    const a = Array.from(off.main(n)), b = Array.from(on.main(n))
    is(b.slice(0, 4).join(), expect(1), `O${level}: every value the phase filed survives the move`)
    is(a.slice(0, 4).join(), expect(1), `O${level}: as without the compaction`)
    ok(b[4] < a[4] / 2, `O${level}: the scratch goes (${b[4]} bytes kept, ${a[4]} without)`)
    // the next call files over the moved records, and the frames kept them
    is(Array.from(on.main(n)).slice(0, 4).join(), expect(2), `O${level}: a second phase over the moved records`)
    is(Array.from(off.main(n)).slice(0, 4).join(), expect(2), `O${level}: as without the compaction, twice`)
  }
})

// The same table across a phase's compaction (module/core.js `__gc_phase`): what
// the phase made keeps its properties under its new address, and the closures
// and arrays made after it where the moved ones stood take none.
test('compact: named properties kept by address follow the objects a phase compaction moves', () => {
  if (!counted()) return
  const src = (compact) => `const fns = [], lists = []
    let count = 0
    const phase = (run) => {
      const mark = __park_mark(), esave = __park_enter(), lsave = __park_low_enter(), bsave = __park_base_enter(mark)
      const out = run()
      let kept = out
      ${compact ? 'if (!__park_safe(mark)) kept = __gc_phase(mark, out, run)' : ''}
      __park_end(esave, bsave, lsave)
      return kept
    }
    export const main = (n) => {
      const made = phase(() => {
        let scratch = []
        for (let i = 0; i < n; i++) {
          scratch.push(new Array(16).fill(i), 'tmp' + i)
          const f = () => i + count
          f.tag = 'f' + i
          fns.push(f)
          const l = [-1, i, i + 1]
          l.shift()
          l.label = 'l' + i
          lists.push(l)
          count = i
        }
        return fns.length
      })
      // new closures and shifted arrays where the moved ones stood
      const after = []
      for (let i = 0; i < n; i++) { const g = () => i; const m = [0, i]; m.shift(); after.push(g, m) }
      let s = 0, bad = 0
      for (let i = 0; i < fns.length; i++) { if (fns[i].tag !== 'f' + (i % n)) bad++; s += fns[i]() }
      for (let i = 0; i < lists.length; i++) { if (lists[i].label !== 'l' + (i % n)) bad++; s += lists[i][0] }
      for (const o of after) if (o.tag !== undefined || o.label !== undefined) bad++
      return [made, bad, s]
    }`
  for (const level of levels(2, 3)) {
    const off = jz(src(false), { optimize: level }).exports, on = jz(src(true), { optimize: level }).exports
    for (let call = 0; call < 2; call++) {
      const a = Array.from(off.main(400)), b = Array.from(on.main(400))
      is(b[1], 0, `O${level}, call ${call}: every property where its object now stands, none on another`)
      is(b.join(), a.join(), `O${level}, call ${call}: as without the compaction`)
    }
  }
})

// The for-in key cache (module/object.js: the key array of the last table a
// for-in enumerated, read only while its epoch holds) names memory it does not
// own. A reset bumps its epoch and leaves the pointer, as a rewound frame that
// filled it does; a compaction rooting it would read the released round,
// whatever the reused memory holds now, as the cached array, and rewrite words
// of live data as its elements.
test('compact: a for-in key cache a reset left is no root of the next round\'s compaction', () => {
  if (!counted()) return
  const src = `const dict = {}
    for (let i = 0; i < 12; i++) dict['k' + i] = i
    let keep = []
    export const keys = () => { let s = 0; for (const k in dict) s += dict[k] + k.length; return s }
    export const step = (i) => { keep = keep.concat([[i, 'x' + i, { i }]]); if (keep.length > 40) keep = keep.slice(20); let s = 0; for (const p of keep) s += p[0] + p[2].i; return s }`
  const { exports, memory } = jz(src)
  const want = oracle(src)
  is(exports.keys(), want.keys(), 'enumerated before the reset')
  for (let i = 0; i < 40; i++) is(exports.step(i), want.step(i), `step(${i})`)
  memory.reset()
  const fresh = oracle(src)
  let last = memory.used, compactions = 0
  for (let i = 0; i < 3000; i++) { is(exports.step(i), fresh.step(i), `after the reset step(${i})`); if (memory.used < last) compactions++; last = memory.used }
  ok(compactions >= 1, `compacted after the reset (${compactions})`)
  is(exports.keys(), fresh.keys(), 'enumerates as before')
})

// A BigInt that is all a binding holds is its 64 bits (ir/bigint.js), and those may spell any block's box: the walk of a
// loop's compaction followed one to the block it spelled (a trap), and the move rewrote it.
const SPELLS = '0x7ff8800000000000n | BigInt(base)', SPELT = (e) => `Number(${e} & 0xffffffffn) === base`
const MK = 'const mk = (a, b) => { const r = []; for (let k = 0; k < a; k++) r.push(k + b); return r }\n'
const ROUND = 'const junk = mk(9, i); keep = mk(3, junk[1] + (keep[2] & 7))'
const kept = (pre, body, said) => `${MK}export let f = (base, m) => { ${pre}; let keep = mk(3, 1); for (let i = 0; i < m; i++) { ${ROUND}; ${body} } return ${said} ? keep[2] : -1 }`
const WORDS = {
  'a local': kept(`let h = ${SPELLS}`, 'if (h === 0n) return -2', SPELT('h')),
  'a local each round steps': kept(`let h = ${SPELLS}`, 'h = h ^ 1n; h = h ^ 1n', SPELT('h')),
  'a binding a closure shares': kept(`let h = ${SPELLS}; const g = () => { h = h + 0n; return h }`, 'g()', SPELT('h')),
  'a captured constant': kept(`const h = ${SPELLS}; const g = (q) => h + q`, 'if (g(0n) === 0n) return -2', SPELT('g(0n)')),
  'a module binding': 'let h = 0n\n' + kept(`h = ${SPELLS}`, 'h += 0n', SPELT('h')),
  'a parameter': `${MK}const go = (h, base, m) => { let keep = mk(3, 1); for (let i = 0; i < m; i++) { ${ROUND} } return ${SPELT('h')} ? keep[2] : -1 }
    export let f = (base, m) => go(${SPELLS}, base, m)`,
  'a word no round changes': kept('const h = 0x7ff8800000000001n ^ BigInt(base); let s = 0n', 's = s ^ (h ^ 1n)', `${SPELT('(h ^ 1n)')} && (m & 1 ? s !== 0n : s === 0n)`),
  'an element no round changes': kept(`const a = new BigInt64Array(2); a[0] = ${SPELLS}; let s = 0n`, 's = s ^ a[0]', `${SPELT('a[0]')} && (m & 1 ? s !== 0n : s === 0n)`),
  'two that change places': kept(`let p = ${SPELLS}, q = p, t = 0n`, 't = p; p = q; q = t', `${SPELT('p')} && ${SPELT('q')}`),
  'a tuple\'s lane': `${MK}const two = (b) => [b | 0x7ff8800000000000n, 1]
    export let f = (base, m) => { const [h, n] = two(BigInt(base)); let keep = mk(3, n); for (let i = 0; i < m; i++) { ${ROUND} } return ${SPELT('h')} ? keep[2] : -1 }`,
  'a dissolved field': kept(`const o = { h: ${SPELLS} }`, 'if (o.h === 0n) return -2', SPELT('o.h')),
  'a view\'s read': kept(`const w = new DataView(new ArrayBuffer(8)); w.setBigInt64(0, ${SPELLS}, true); const h = w.getBigInt64(0, true)`, 'if (h === 0n) return -2', SPELT('h')),
  'beside a text the move forwards': kept(`let h = ${SPELLS}, s = 'x'`, "s = 'y' + s; if (s.length > 9) s = 'x' + i; h ^= 0n", `${SPELT('h')} && s.charCodeAt(0) !== 0`),
}
test('compact: a word that spells a block\'s box is no root of a loop\'s compaction', () => {
  const rows = [8, 1024, 1200, 2048, 4096].flatMap(base => [[base, 0], [base, 41], [base, 300]])
  for (const level of levels(0, 2, 3)) for (const [name, src] of Object.entries(WORDS)) {
    const optimize = level ? { level, compactSlack: 1024 } : level, want = oracle(src).f
    const { f } = jz(src, { optimize }).exports
    for (const args of rows) is(f(...args), want(...args), `O${level}: ${name}, f(${args})`)
    if (level && !onKernel()) ok(/\$__gc_begin/.test(compile(src, { optimize, wat: true })), `O${level}: ${name}: the loop compacts`)
  }
})

// A store that names a callback's parameter (`x.push([r, 1])`) is emitted from a node rebuilt with the walk's local in the
// parameter's place: it is the escape site its source is, and the log takes the container it wrote into, which the round
// then drops from the only place its own locals reach (`T[i] = null`), a caller alone holding it.
const FILLED = {
  'an array, pushed': ['[]', 'x.push([r, 1])', 'x[k][0] + x[k][1]', 'x.length'], 'an array, stored': ['[0, 0]', 'x[r % 2] = [r, 1]', 'x[k][0] + x[k][1]', 'x.length'],
  'a Map': ['new Map()', 'x.set(r, [r, 1])', "x.get([...x.keys()][k])[0]", 'x.size'], 'a Set': ['new Set()', 'x.add([r, 1])', '[...x][k][0]', 'x.size'],
  'a record': ['{ v: null }', 'x.v = [r, 1]', 'x.v[0] + x.v[1]', '1'], 'a dictionary': ['{}', "x['k' + r] = [r, 1]", 'x[Object.keys(x)[k]][0]', 'Object.keys(x).length'],
}
const WALKS = {
  forEach: (s) => `[i, i + 1].forEach((r) => { ${s} })`, map: (s) => `[i, i + 1].map((r) => { ${s}; return r })`, 'an expression': (s) => `[i, i + 1].forEach((r) => ${s})`,
  'a walk in a walk': (s) => `[i].forEach((q) => { [q, q + 1].forEach((r) => { ${s} }) })`, reduce: (s) => `[i, i + 1].reduce((a, r) => { ${s}; return a + r }, 0)`, 'a Set\'s': (s) => `new Set([i, i + 1]).forEach((r) => { ${s} })`,
}
test('compact: what a callback run in place stores into an older container is logged as its source\'s store', () => {
  for (const level of levels(2, 3)) for (const [name, [make, store, read, count]] of Object.entries(FILLED)) for (const [walk, on] of Object.entries(WALKS)) {
    const src = `const run = (T, n, d) => { if (d > 0) return run(T, n, d - 1); let acc = 0, s = ''; for (let i = 0; i < n; i++) { const x = T[i]; if (x) { ${on(store)}; T[i] = null } s = 'y' + i; acc += s.length } return acc }
      export let f = (n) => { const xs = []; for (let q = 0; q < n; q++) xs.push(${make}); let h = run(xs.slice(), n, 1); for (const x of xs) { for (let k = 0; k < ${count}; k++) h = (h * 7 + ${read}) % 1000003 } return h }`
    const optimize = { level, compactSlack: 8 }, { f } = jz(src, { optimize }).exports, want = oracle(src).f
    for (const n of [3, 60, 300]) is(f(n), want(n), `O${level}: ${name}, ${walk}, f(${n})`)
    if (!onKernel()) ok(/\$__gc_begin/.test(compile(src, { optimize, wat: true })), `O${level}: ${name}, ${walk}: the loop compacts`)
  }
})
