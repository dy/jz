// Node's Buffer (src/std/buffer.js): a class over Uint8Array, held to the Buffer of the
// node that runs the test: random calls of the library as node reads it and as jz compiles
// it, then programs whole (the global, the `buffer` module, a class over Buffer), and the
// host's side: a Buffer goes in and comes out as one.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import source from '../src/std/buffer.js'
import { onKernel, onWasi, OPT_LEVEL } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { METHODS, STATICS, calls, outcome, nodeErrs } from './_buffer-calls.js'

const direct = (on, name, args) => on[name](...args)
/** The calls whose answer, error or bytes are another through `call` than Node's. */
const apart = (list, B, call) => list.filter(c => !nodeErrs(c)).flatMap(c => {
  const want = outcome(c, Buffer, direct), got = outcome(c, B, call)
  return want.out === got.out ? [] : [`${want.said}: node ${want.out}, here ${got.out}`]
})

test('Buffer: the library read by node answers as node does', async () => {
  if (OPT_LEVEL != null || onKernel() || onWasi()) return
  const { Buffer: Mine } = await import('data:text/javascript,' + encodeURIComponent(source))
  is(apart(calls(1, 40000), Mine, direct).slice(0, 5), [])
})

// one export a member: the call, or its error as text
const P = 'a, b, c, d, e', guarded = (params, call) => `(${params}) => { try { return ${call} } catch (e) { return { err: [e.name, e.code ?? '', e.message] } } }`
const wide = (name) => /^writeBig/.test(name)
const LIBRARY = [...METHODS.map(m => `export let m_${m} = ${guarded(`s, ${P}`, `s.${m}(${wide(m) ? 'BigInt(a), b' : P})`)}`),
  ...STATICS.map(m => m === 'of' ? `export let s_of = ${guarded('...a', 'Buffer.of(...a)')}` : `export let s_${m} = ${guarded(P, `Buffer.${m}(${P})`)}`)].join('\n')
test('Buffer: the library compiled answers as node does', () => {
  if (onWasi()) return
  const { exports } = jz(LIBRARY)
  is(apart(calls(2, 12000), Buffer, (on, name, a) => {
    // (the host's BigInt goes in as its decimal)
    const v = on === Buffer ? exports['s_' + name](...a) : exports['m_' + name](on, ...wide(name) ? [String(a[0]), a[1]] : a)
    if (v !== null && typeof v === 'object' && 'err' in v) { const [name, code, message] = v.err; throw { name, code, message } }
    return v
  }).slice(0, 5), [])
})

const PROGRAMS = {
  'the global': `export let f = () => {
  let b = Buffer.from('héllo wörld'), r = []
  r.push(b.length, b.toString(), b.toString('hex'), b.toString('base64'), b.slice(1, 3).toString('latin1'))
  let c = Buffer.alloc(8); c.writeUInt32LE(0xdeadbeef, 0); c.writeInt16BE(-2, 4); r.push(c.readUInt32LE(0), c.readInt16BE(4), c.toString('hex'), c[0])
  r.push(Buffer.concat([b, c]).length, Buffer.isBuffer(c), Buffer.isBuffer(new Uint8Array(2)), c.equals(Buffer.from(c)), Buffer.byteLength('é'), b.indexOf('w'), b.includes('zz'))
  r.push('' + b, JSON.stringify(Buffer.from([1, 2])), Buffer.compare(b, c), c instanceof Uint8Array, new Buffer(3).length, Buffer('ab') + '', b.write('XY', 2), b.toString())
  return r.join('|')
}`,
  'what an array does with one': `export let f = () => {
  let a = Buffer.from([1, 2, 3]), b = Buffer.alloc(4), r = []
  r.push(a.map(x => x * 2).toString('hex'), a.subarray(1).toString('hex'), a.filter(x => x > 1).toString('hex'), [...a].join(), Array.from(a.entries()).length, Object.keys(a).join())
  for (const x of a) r.push(x)
  r.push([a, b].join('|'), a == '\\x01\\x02\\x03', a + 'x', \`\${a}\`.length, Buffer.from(JSON.parse(JSON.stringify(a))).equals(a))
  let l = [Buffer.from('b'), Buffer.from('a')].sort(Buffer.compare); r.push(l.map(x => x.toString()).join())
  let d = Buffer.alloc(5, 'ab'); d[1] = 300; d.set([7, 8], 3); r.push(d.toString('hex'), d.readUIntBE(0, 3), d.swap16 !== undefined, typeof d.nope)
  try { d.readUInt32LE(3) } catch (e) { r.push(e.code, e.name, e.message, e instanceof RangeError) }
  try { Buffer.from(5) } catch (e) { r.push(e.code, e.name, e.message, e instanceof TypeError) }
  return r.join('~')
}`,
  "a program's own Buffer": `class Buffer { constructor(n) { this.n = n } static from(n) { return new Buffer(n + 1) } toString() { return 'own' + this.n } }
export let f = () => new Buffer(1) + '|' + Buffer.from(3)`,
  'a parameter of the name': `class Fake { constructor(n) { this.n = n } }
let wrap = (Buffer) => new Buffer(3)
export let f = () => wrap(Fake).n + Buffer.from('q').length`,
  'feature tests': `export let f = () => [typeof Buffer, typeof Buffer.from, typeof Buffer !== 'undefined' && Buffer.isBuffer(Buffer.alloc(1))].join()`,
  'text built a line at a time': `const LINE = 60
export let f = () => {
  const out = Buffer.allocUnsafe(61 * 4); let at = 0
  const line = (s) => { for (let i = 0; i < LINE; i++) out[at++] = s.charCodeAt(i % s.length); out[at++] = 10 }
  line('GGCCGG'); line('ACGT'); at += out.write('done\\n', at)
  return out.toString('ascii', 0, at)
}`,
}
for (const [name, src] of Object.entries(PROGRAMS)) test('Buffer: ' + name, () => is(jz(src).exports.f(), oracle(src).f()))

test("Buffer: node's module, by either name", () => {
  const src = `import { Buffer as B } from 'node:buffer'
    import * as buffer from 'buffer'
    export let f = () => [B.from([1, 2]) instanceof Buffer, buffer.Buffer.from('q').length, B === Buffer, B.from('zz').toString('hex')].join()`
  is(jz(src).exports.f(), 'true,1,true,7a7a')
})

test("Buffer: a host's goes in, the module's comes out as one", () => {
  if (onWasi()) return
  const { exports: e } = jz(`
    export let kind = (b) => Buffer.isBuffer(b) + '|' + (b instanceof Buffer) + '|' + (b instanceof Uint8Array)
    export let hex = (b) => b.toString('hex')
    export let make = (s) => Buffer.from(s)
    export let cat = (a, b) => Buffer.concat([a, b])
    export let set = (b, i, v) => { b[i] = v; return b.length }
    export let bytes = (n) => new Uint8Array(n)
    export let within = (b) => ({ b, c: Buffer.from('q') })
    export let all = (l) => Buffer.concat(l).length
    class V extends Float32Array { sum() { return this[0] + this[1] } }
    export let view = () => new V([1.5, 2])`)
  const h = Buffer.from('héllo')
  is([e.kind(h), e.kind(new Uint8Array(3)), e.kind(null)], ['true|true|true', 'false|false|true', 'false|false|false'])
  is(e.hex(h), h.toString('hex'))
  const m = e.make('abc')
  is([Buffer.isBuffer(m), m.toString()], [true, 'abc'])
  is([e.cat(h, Buffer.from('!')).toString(), e.all([h, h])], ['héllo!', 12])
  const w = Buffer.from([1, 2, 3]), u = new Uint8Array([1, 2, 3])
  is([e.set(w, 1, 9), [...w], e.set(u, 1, 9), [...u]], [3, [1, 9, 3], 3, [1, 9, 3]])
  is([Buffer.isBuffer(e.bytes(2)), e.view().constructor.name], [false, 'Float32Array'])
  const { b, c } = e.within(h)
  is([Buffer.isBuffer(b), b.toString(), Buffer.isBuffer(c)], [true, 'héllo', true])
})

test('Buffer: a program carries what it calls', () => {
  if (onKernel()) return
  const none = compile('export let f = (n) => new Uint8Array(n).length'), text = compile('export let f = () => Buffer.from("ab").length')
  ok(none.length < 4000, `no Buffer, no library: ${none.length}`)
  if (OPT_LEVEL == null) ok(text.length < 16000, `one encoding of nine: ${text.length}`)
})
