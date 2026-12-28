// An object of the module that inherits from another reaches the host as itself (interop.js linkedHandle): its own
// members and the inherited ones, its accessors, its prototypes and its identity are the module's, asked of it live.
// A typed array that inherits from an object of the module's (npm `buffer`'s way) reaches it as an array of its bytes
// with the same members (linkedView). Every check answers on the module what it answers on the same source in the host.
import test from 'tst'
import { is } from 'tst/assert.js'
import { inspect } from 'node:util'
import { levels, onWasi, onKernel } from './_matrix.js'
import { jz, oracle } from './util.js'

const agree = (src, checks) => {
  if (onWasi() || onKernel()) return   // (the JavaScript host's objects)
  const said = (f, m) => { try { return inspect(f(m), { depth: 5 }) } catch (e) { return 'threw ' + e.name } }
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports
    for (const [name, f] of Object.entries(checks)) is(said(f, got), said(f, host), `${name} at ${optimize}`)
  }
}

test('host handles: an object that inherits is the module\'s own', () => agree(`function Emitter() { this.seen = []; this.on1 = null }
Emitter.prototype.on = function (k, f) { this.on1 = f; return this }
Emitter.prototype.emit = function (k, ...a) { if (this.on1) this.on1.apply(this, a); return this.seen.length }
function Stream(n) { Emitter.call(this); this.n = n }
Object.setPrototypeOf(Stream.prototype, Emitter.prototype)
Stream.prototype.write = function (x) { this.seen.push(x); this.emit('data', x); return this.seen.join(',') }
Object.defineProperty(Stream.prototype, 'size', { get() { return this.seen.length } })
Object.defineProperty(Stream.prototype, 'level', { get() { return this._l === undefined ? 1 : this._l }, set(v) { this._l = v * 2 } })
class Duplex extends Stream { constructor(n) { super(n); this.open = true } end() { this.open = false; return super.write('end') } get [Symbol.toStringTag]() { return 'Dup' } *[Symbol.iterator]() { yield* this.seen } }
export let made = (n) => new Duplex(n)
export let plain = (n) => new Stream(n)
export let bare = () => { const o = Object.create({ up: 1, f() { return this.k } }); o.k = 5; return o }
let kept = null
export let keep = (o) => { kept = o; return o instanceof Stream }
export let same = (o) => o === kept
export let hold = () => kept
export let give = (f) => f(new Duplex(9), { a: new Stream(3) })
export let count = (o) => o.seen.length`, {
  write: (m) => { const d = m.made(1); return [d.write('a'), d.write('b'), d.size, d.n, d.open, d.end(), d.open, d.seen.join()] },
  on: (m) => { const d = m.made(1), got = []; const r = d.on('data', function (x) { got.push(x, this === d) }); d.write('q'); return [r === d, got] },
  setter: (m) => { const d = m.plain(1); d.level = 4; return [d.level, d._l, Object.keys(d)] },
  store: (m) => { const d = m.plain(1); d.extra = 7; d.n = 3; m.keep(d); return [m.hold().extra, m.hold().n, m.hold() === d, m.same(d)] },
  keys: (m) => { const d = m.made(2); return [Object.keys(d), 'write' in d, 'nope' in d, Object.hasOwn(d, 'write'), Object.hasOwn(d, 'n'), JSON.stringify(d), { ...d }] },
  proto: (m) => { const d = m.made(2), e = m.made(3), p = Object.getPrototypeOf(d); return [p === Object.getPrototypeOf(e), typeof p.end, Object.getPrototypeOf(Object.getPrototypeOf(Object.getPrototypeOf(p))) === Object.prototype, Object.getOwnPropertyNames(p)] },
  tag: (m) => { const d = m.made(2); d.write('x'); d.write('y'); return [Object.prototype.toString.call(d), [...d]] },
  // (a constructor function's name, which `inspect` prints, is not the module's to give)
  print: (m) => inspect(m.bare()),
  bare: (m) => { const b = m.bare(); return [b.up, b.f(), b.k, Object.keys(b)] },
  give: (m) => m.give((d, o) => [d.write('z'), o.a.n, o.a.write('k')]),
  del: (m) => { const d = m.plain(1); delete d.n; return ['n' in d, Object.keys(d)] },
  arg: (m) => { const d = m.plain(1); d.write(1); d.write(2); return [m.count(d), m.keep(d), m.keep({ a: 1 })] },
  sub: (m) => { const d = m.plain(1), s = Object.create(d); s.n = 9; return [d.n, s.n, s.size] },
  thr: (m) => { try { m.plain(1).size = 2; return 'no' } catch (e) { return e.constructor.name } },
}))

test('host handles: a typed array that inherits', () => agree(`function B(n, o, l) { const b = typeof n === 'number' ? new Uint8Array(n) : new Uint8Array(n, o, l); Object.setPrototypeOf(b, B.prototype); return b }
Object.setPrototypeOf(B.prototype, Uint8Array.prototype)
Object.setPrototypeOf(B, Uint8Array)
B.from = (s) => { const b = B(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b }
B.prototype.toString = function () { let s = ''; for (let i = 0; i < this.length; i++) s += String.fromCharCode(this[i]); return s }
B.prototype.slice = function (a, b) { const s = this.subarray(a, b); Object.setPrototypeOf(s, B.prototype); return s }
B.prototype.up = function () { for (let i = 0; i < this.length; i++) this[i] -= 32; return this }
Object.defineProperty(B.prototype, 'parent', { get: function () { return this.length } })
B.prototype._isB = true
export let mk = (s) => B.from(s)
export let plain = () => new Uint8Array([1, 2])
export let call = (f) => { const b = B.from('hello'); f(b); return b.toString() }
let kept = null
export let keep = (b) => { kept = b; return b instanceof B }
export let text = () => kept.toString() + kept.length`, {
  text: (m) => [String(m.mk('abc')), m.mk('abc').toString(), '' + m.mk('xy'), m.mk('abc').length, m.mk('abc').parent, m.mk('abc')._isB, m.mk('ab') instanceof Uint8Array, [...m.mk('ab')]],
  slice: (m) => [String(m.mk('abcdef').slice(1, 3)), m.mk('abcdef').slice(1, 3).length],
  up: (m) => { const b = m.mk('abc'); const r = b.up(); return [r === b, String(b), b[0]] },
  cb: (m) => { let k; const r = m.call((b) => { k = b; b[0] = 74 }); return [r, String(k), k.parent, String(k.slice(1, 3)), String(k.up()), k[1]] },
  back: (m) => { let k; m.call((b) => { k = b }); k[0] = 77; return [m.keep(k), m.text()] },
  same: (m) => { const b = m.mk('qrs'); b[0] = 65; return [m.keep(b), m.text(), m.keep(new Uint8Array(3))] },
  plain: (m) => [String(m.plain()), Object.getPrototypeOf(m.plain()) === Uint8Array.prototype],
  sub: (m) => [m.mk('abc').subarray(1).length, ArrayBuffer.isView(m.mk('a')), new TextDecoder().decode(m.mk('héy'.slice(0, 1)))],
}))
