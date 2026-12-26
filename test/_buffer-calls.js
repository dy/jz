// Random calls of Node's Buffer, one table for the library read by Node and the
// library compiled by jz (test/buffer.js): `calls(seed, n)` lists them as
// { name, stat, self, args }, `self` and `args` making fresh values of a Buffer class.
const Real = globalThis.Buffer
const NAMES = Object.getOwnPropertyNames(Real.prototype).filter(n => /^(read|write)(U?[Ii]nt|Big|Double|Float)/.test(n) && !/Uint/.test(n))
export const METHODS = ['toString', 'toLocaleString', 'toJSON', 'inspect', 'equals', 'compare', 'slice', 'subarray', 'fill', 'indexOf', 'lastIndexOf', 'includes', 'write', 'swap16', 'swap32', 'swap64', 'copy', 'at', 'join', ...NAMES]
export const STATICS = ['alloc', 'from', 'byteLength', 'compare', 'isEncoding', 'isBuffer', 'concat', 'of', 'copyBytesFrom']

export function calls(seed, n) {
  const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
  const int = k => Math.floor(r() * k), pick = a => a[int(a.length)], times = (k, f) => Array.from({ length: k }, f)
  const enc = () => pick(['utf8', 'utf-8', 'UTF8', 'latin1', 'binary', 'ascii', 'hex', 'HEX', 'base64', 'base64url', 'ucs2', 'utf16le', 'UTF-16LE', 'ucs-2', undefined, 'nope', '', null])
  const text = () => pick([() => '', () => 'abc',
    () => times(int(12), () => String.fromCharCode(pick([97 + int(3), 48 + int(10), 0xe9, 0x20ac, 0xd83d, 0xde00, 200 + int(60)]))).join(''),
    () => times(int(14), () => pick([...'0123456789abcdefABCDEF', ...(r() < .1 ? 'xz ' : '')])).join(''),
    () => Real.from(times(int(9), () => int(256))).toString(pick(['base64', 'base64url'])) + pick(['', '', '=', '==', ' ', '\n', '*']),
    () => '\u{1f600}é€a'.slice(0, 1 + int(5))])()
  const off = () => pick([undefined, 0, 1, 2, 3, 5, 8, 9, 12, -1, -3, -20, 1.5, NaN, 4294967297, '2', null, 1e10])
  const small = () => pick([undefined, 0, 1, 2, 3, 4, 5, 6, 7, 8]), width = () => pick([1, 2, 3, 4, 5, 6, off()]), at = () => pick([off(), small()])
  const num = () => pick([0, 1, 255, 256, -1, -128, -129, 127, 128, 65535, 65536, 0x7fffffff, 0x80000000, 0xffffffff, 0x100000000, -0x80000000, 1.7, -1.7, NaN, Infinity, 2 ** 40, 2 ** 47, 2 ** 48 - 1, -(2 ** 47), 3.14159, 1e300, '12'])
  // jz's BigInt is 64 bits: a value its width holds, compared as those bits
  const big = signed => () => pick([0n, 1n, 2n ** 63n - 1n, 123456789012345678n, ...signed ? [-1n, -(2n ** 63n)] : [2n ** 63n, 2n ** 64n - 1n]])
  const bytes = () => { const a = times(int(13), () => pick([97, 98, 99, int(256), int(4)])); return B => B.from(a) }
  const val = () => pick([text, num, bytes, () => { const b = bytes(); return B => new Uint8Array(b(B)) }, () => null, () => true])()
  const offEnc = () => pick([off(), enc()]), some = (...f) => f.slice(0, 1 + int(f.length)).map(g => g())
  // Node 25.9 aborts on a search for a lone surrogate, Node 24.24 on one for a number up to an end that is null
  const sought = (...f) => some(...f).map((x, i) => typeof x === 'string' ? x.toWellFormed() : i === 2 ? x ?? undefined : x)
  const M = {
    toString: () => some(enc, off, off), toLocaleString: () => some(enc, off, off), toJSON: () => [], inspect: () => [],
    equals: () => [bytes()], compare: () => some(bytes, small, small, small, small), slice: () => some(off, off), subarray: () => some(off, off),
    fill: () => some(val, offEnc, offEnc, enc), indexOf: () => sought(val, offEnc, enc), lastIndexOf: () => sought(val, off, enc), includes: () => sought(val, off, enc),
    write: () => some(text, offEnc, offEnc, enc), swap16: () => [], swap32: () => [], swap64: () => [],
    copy: () => [bytes(), ...some(off, off, off)], at: () => some(small), join: () => ['-'],
  }
  for (const name of NAMES) {
    const wide = /Int(LE|BE)$/.test(name) && !/64/.test(name)
    M[name] = name.startsWith('read') ? () => wide ? some(at, width) : some(at) : () => wide ? some(num, at, width) : some(/Big/.test(name) ? big(!/U/.test(name)) : num, at)
  }
  const source = () => pick([text, bytes, () => pick([[1, 2, 300, -1], [], [1.5, '7'], { length: 2, 0: 5, 1: 6 }, { type: 'Buffer', data: [1, 2] }, {}, null, 5, undefined, true]), () => () => new Uint8Array([1, 2, 3]).buffer, () => () => new Float64Array([1, 2.5, 300])])()
  const S = {
    alloc: () => some(() => pick([0, 1, 5, 9, -1, NaN, '3']), val, enc), from: () => some(source, () => pick([enc(), 0, 1, 2, 9]), small),
    byteLength: () => some(() => pick([text, bytes, () => 5])(), enc), compare: () => [bytes(), bytes()], isEncoding: () => [enc()], isBuffer: () => [pick([bytes, () => 1, () => null])()],
    concat: () => { const l = times(int(4), bytes), k = small(); return [B => l.map(f => f(B)), k] }, of: () => some(num, num), copyBytesFrom: () => some(() => () => new Uint16Array([1, 2, 515]), off, off),
  }
  return times(n, () => {
    const stat = r() < .25, name = pick(stat ? STATICS : METHODS), self = stat ? null : bytes(), args = (stat ? S : M)[name]()
    return { name, stat, self, args: B => args.map(x => typeof x === 'function' ? x(B) : x) }
  })
}

const J = (a) => { try { return JSON.stringify(a, (k, v) => typeof v === 'bigint' ? v + 'n' : v instanceof Uint8Array ? 'u8' + [...v] : v) } catch { return '?' } }
const show = (v, B) => typeof v === 'bigint' ? BigInt.asIntN(64, v) + 'n' : v instanceof Uint8Array ? (v instanceof B ? 'Buffer' : 'Uint8Array') + '[' + [...v] + ']' : typeof v === 'object' ? J(v) : Object.is(v, -0) ? '-0' : typeof v + ':' + String(v)
/** One call as text: the call, its answer or its error, and the bytes it left in the receiver and in a target. */
export function outcome({ name, stat, self, args }, B, call) {
  const on = stat ? B : self(B), a = args(B)
  const said = `${stat ? 'Buffer' : J([...on])}.${name}(${J(a)})`
  let out
  try { out = show(call(on, name, a), B) } catch (e) { out = `${e.name} ${e.code ?? ''} ${e.message}` }
  // the text an error shows of a lone surrogate, escaped or not, is Node's own by version
  return { said, out: out.replace(/Received '.*/s, '') + (stat ? '' : ' leaves ' + [...on]) + (name === 'copy' ? ' in ' + [...a[0]] : '') }
}
const TEXT = /ucs|utf-?16/i, BASE64 = /base64/i
/** Where a version of Node errs: a utf16le search that finds nothing in an odd number of bytes answers a position, and
 *  before 24.24 base64 reads the low byte of a character past U+00FF, where it skips every other that is no digit. */
export const nodeErrs = ({ name, stat, self, args }) => {
  const a = args(Real), said = J(a)
  return !stat && /ndexOf|includes/.test(name) && self(Real).length % 2 === 1 && TEXT.test(said) || BASE64.test(said) && a.some(x => typeof x === 'string' && /[^\0-\xff]/.test(x))
}
