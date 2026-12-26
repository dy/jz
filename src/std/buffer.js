/**
 * `jz:buffer` – Node's `Buffer` (https://nodejs.org/api/buffer.html): a class
 * over `Uint8Array`, so an element is a byte array's and only the members
 * Node defines anew are here. Written after Node's lib/buffer.js and
 * lib/internal/buffer.js (its errors' names, codes and texts among them) and
 * held to Node's own by test/buffer.js.
 *
 * The number members come of one table, `read…` and `write…` by width, sign
 * and byte order, each under both of Node's spellings (`UInt`, `Uint`).
 *
 * Apart from Node: `allocUnsafe` gives zeroes; every buffer has an
 * ArrayBuffer of its own (Node's small ones share a pool, seen through
 * `buf.buffer`); a BigInt is its 64 bits, so a BigInt write refuses none; the
 * undocumented `parent` and `offset`, `transcode`, `Blob` and `File` are not
 * here.
 *
 * @module std/buffer
 */

// [name, bytes, lowest, highest] of the integers a Number holds exactly
const INTS = [['Int8', 1], ['Int16', 2], ['Int32', 4]].flatMap(([n, w]) =>
  [[n, w, -(2 ** (8 * w - 1)), 2 ** (8 * w - 1) - 1], ['U' + n, w, 0, 2 ** (8 * w) - 1]])
// both spellings of a member, `readUInt8` and `readUint8`
const spelled = (name, text) => name.includes('UInt') ? [text(name), text(name.replace('UInt', 'Uint'))] : [text(name)]
const byte = (i) => i ? `this[o + ${i}]` : 'this[o]'

const readInt = ([name, w, lo], little) => {
  const word = Array.from({ length: w }, (_, i) => { const up = 8 * (little ? i : w - 1 - i); return up ? `${byte(i)} << ${up}` : byte(i) }).join(' | ')
  const value = w === 4 ? lo ? word : `(${word}) >>> 0` : lo ? `(${word}) << ${32 - 8 * w} >> ${32 - 8 * w}` : word
  return spelled(`read${name}${w > 1 ? little ? 'LE' : 'BE' : ''}`, m => `  ${m}(o = 0) { __in(this, o, ${w}); return ${value} }`)
}
const writeInt = ([name, w, lo, hi], little) => {
  const put = Array.from({ length: w }, (_, i) => { const up = 8 * (little ? i : w - 1 - i); return `${byte(i)} = ${up ? `v >> ${up}` : 'v'}` }).join('; ')
  return spelled(`write${name}${w > 1 ? little ? 'LE' : 'BE' : ''}`, m =>
    `  ${m}(x, o = 0) { let v = +x; ${w === 1 ? '__num(o, "offset"); ' : ''}if (v > ${hi} || v < ${lo}) __range("value", ">= ${lo} and <= ${hi}", v); __in(this, o, ${w}); ${put}; return o + ${w} }`)
}
// a float's and a BigInt's bytes pass through `__dv`
const WIDE = [['Float', 4, 'Float32'], ['Double', 8, 'Float64'], ['BigInt64', 8, 'BigInt64'], ['BigUInt64', 8, 'BigUint64']]
const readWide = ([name, w, as], little) => spelled(`read${name}${little ? 'LE' : 'BE'}`, m =>
  `  ${m}(o = 0) { __in(this, o, ${w}); for (let i = 0; i < ${w}; i++) __b8[i] = this[o + i]; return __dv.get${as}(0, ${little}) }`)
const writeWide = ([name, w, as], little) => spelled(`write${name}${little ? 'LE' : 'BE'}`, m =>
  `  ${m}(x, o = 0) { ${name.startsWith('Big') ? '' : 'x = +x; '}__in(this, o, ${w}); __dv.set${as}(0, x, ${little}); for (let i = 0; i < ${w}; i++) this[o + i] = __b8[i]; return o + ${w} }`)
// `readIntLE(offset, byteLength)`, of one to six bytes
const readSized = (sign, little) => spelled(`read${sign}${little ? 'LE' : 'BE'}`, m => `  ${m}(o, n) {
    if (o === undefined) __num(o, "offset")
    __width(n)
    __in(this, o, n)
    let v = 0
    ${little ? 'for (let i = n - 1; i >= 0; i--)' : 'for (let i = 0; i < n; i++)'} v = v * 256 + this[o + i]
    return ${sign === 'Int' ? 'v >= 2 ** (8 * n - 1) ? v - 2 ** (8 * n) : v' : 'v'}
  }`)
const writeSized = (sign, little) => spelled(`write${sign}${little ? 'LE' : 'BE'}`, m => `  ${m}(x, o, n) {
    __width(n)
    let v = +x
    if (n === 1) __num(o, "offset")
    ${sign === 'Int' ? 'let hi = 2 ** (8 * n - 1) - 1, lo = -hi - 1' : 'let hi = 2 ** (8 * n) - 1, lo = 0'}
    if (v > hi || v < lo) __range("value", n > 4 ? ${sign === 'Int' ? '">= -(2 ** " + (8 * n - 1) + ") and < 2 ** " + (8 * n - 1)' : '">= 0 and < 2 ** " + 8 * n'} : ">= " + lo + " and <= " + hi, v)
    __in(this, o, n)
    v = Math.trunc(v)
    ${little ? 'for (let i = 0; i < n; i++)' : 'for (let i = n - 1; i >= 0; i--)'} { this[o + i] = v; v = Math.floor(v / 256) }
    return o + n
  }`)

const both = (make, rows) => rows.flatMap(r => [...make(r, true), ...r[1] === 1 ? [] : make(r, false)])
const NUMBERS = [...both(readInt, INTS), ...both(writeInt, INTS), ...both(readWide, WIDE), ...both(writeWide, WIDE),
  ...['Int', 'UInt'].flatMap(s => [...readSized(s, true), ...readSized(s, false), ...writeSized(s, true), ...writeSized(s, false)])].join('\n')

const swap = (w) => `  swap${8 * w}() {
    let n = this.length
    if (n % ${w} !== 0) __fail(RangeError("Buffer size must be a multiple of ${8 * w}-bits"), "ERR_INVALID_BUFFER_SIZE")
    for (let i = 0; i < n; i += ${w}) for (let a = i, b = i + ${w - 1}; a < b; a++, b--) { let t = this[a]; this[a] = this[b]; this[b] = t }
    return this
  }`

export default `
export class Buffer extends Uint8Array {
  static poolSize = 8192
  static alloc(size, fill, e) { __size(size); let b = new Buffer(+size); return fill !== undefined && fill !== 0 && size > 0 ? __fill(b, fill, 0, b.length, e) : b }
  static allocUnsafe(size) { __size(size); return new Buffer(+size) }
  static allocUnsafeSlow(size) { __size(size); return new Buffer(+size) }
  static from(v, e, n) {
    if (typeof v === "string") { let k = !e || typeof e !== "string" ? 1 : __enc(e); if (k === 0) __unknown(e); return __ofText(v, k) }
    if (v instanceof ArrayBuffer) {
      let o = e === undefined ? 0 : +e
      if (o !== o) o = 0
      let most = v.byteLength - o
      if (most < 0) __bounds("offset")
      if (n === undefined) return new Buffer(v, o)
      n = +n
      if (n > most) __bounds("length")
      return new Buffer(v, o, n > 0 ? n : 0)
    }
    if (Array.isArray(v)) return __ofList(v)
    if (v !== null && typeof v === "object") {
      if (v instanceof Uint8Array) { let b = new Buffer(v.length); b.set(v); return b }
      if (ArrayBuffer.isView(v)) return __ofList(v)
      let held = v.valueOf()
      if (held !== v && held != null && (typeof held === "string" || typeof held === "object")) return Buffer.from(held, e, n)
      if (v.length !== undefined) return typeof v.length === "number" ? __ofList(v) : new Buffer(0)
      if (v.type === "Buffer" && Array.isArray(v.data)) return __ofList(v.data)
    }
    __type("first argument", "of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object", v)
  }
  static of(...items) { return __ofList(items) }
  static copyBytesFrom(v, o, n) {
    if (!ArrayBuffer.isView(v) || v instanceof DataView) __type('"view" argument', "an instance of TypedArray", v)
    let len = v.length, from = 0, to = len
    if (len === 0) return new Buffer(0)
    if (o !== undefined) { __int(o, "offset", 9007199254740991); from = o; if (o >= len) return new Buffer(0) }
    if (n !== undefined) { __int(n, "length", 9007199254740991); if (from + n < to) to = from + n }
    if (to <= from) return new Buffer(0)
    let w = v.byteLength / len, b = new Buffer((to - from) * w)
    b.set(new Uint8Array(v.buffer, v.byteOffset + from * w, b.length))
    return b
  }
  static isBuffer(v) { return v instanceof Buffer }
  static isEncoding(e) { return typeof e === "string" && e.length > 0 && __enc(e) !== 0 }
  static byteLength(v, e) {
    if (typeof v === "string") { let k = e ? __enc(e) : 1; return __long(v, k ? k : 1) }
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v.byteLength
    __type('"string" argument', "of type string or an instance of Buffer or ArrayBuffer", v)
  }
  static compare(a, b) { __bytes(a, "buf1"); __bytes(b, "buf2"); return __order(a, 0, a.length, b, 0, b.length) }
  static concat(list, n) {
    if (!Array.isArray(list)) __type('"list" argument', "an instance of Array", list)
    if (list.length === 0) return new Buffer(0)
    let all = 0
    if (n !== undefined) __int(n, "length", 9007199254740991)
    for (let i = 0; i < list.length; i++) { let b = list[i]; if (!(b instanceof Uint8Array)) __type('"list[' + i + ']" argument', "an instance of Buffer or Uint8Array", b); all += b.length }
    let out = new Buffer(n === undefined ? all : +n), at = 0
    for (let i = 0; i < list.length && at < out.length; i++) {
      let b = list[i], room = out.length - at
      out.set(b.length > room ? b.subarray(0, room) : b, at)
      at += b.length
    }
    return out
  }

  __set(v, o, end) { for (let i = o; i < end; i++) this[i] = v; return this }
  toString(e, from, to) {
    let n = this.length
    if (from === undefined || from <= 0) from = 0
    else if (from >= n) return ""
    else { from = Math.trunc(from); if (from !== from) from = 0 }
    if (to === undefined || to > n) to = n
    else { to = Math.trunc(to); if (to !== to) to = 0 }
    if (to <= from) return ""
    let k = e === undefined ? 1 : __enc(e)
    if (k === 0) __unknown(e)
    return __text(this, from, to, k)
  }
  toLocaleString(e, from, to) { return this.toString(e, from, to) }
  toJSON() { let data = []; for (let i = 0; i < this.length; i++) data.push(this[i]); return { type: "Buffer", data } }
  inspect() {
    let s = "<Buffer", n = this.length, m = n < 50 ? n : 50
    for (let i = 0; i < m; i++) s += " " + __hexText(this, i, i + 1)
    return s + (n > 50 ? " ... " + (n - 50) + " more byte" + (n > 51 ? "s" : "") : n ? "" : " ") + ">"
  }
  equals(b) { __bytes(b, "otherBuffer"); return this.length === b.length && __order(this, 0, this.length, b, 0, b.length) === 0 }
  compare(b, from, to, at, end) {
    __bytes(b, "target")
    if (from === undefined) from = 0; else __int(from, "targetStart", 9007199254740991)
    if (to === undefined) to = b.length; else __int(to, "targetEnd", b.length)
    if (at === undefined) at = 0; else __int(at, "sourceStart", 9007199254740991)
    if (end === undefined) end = this.length; else __int(end, "sourceEnd", this.length)
    if (at >= end) return from >= to ? 0 : -1
    if (from >= to) return 1
    return __order(this, at, end - at, b, from, to - from)
  }
  copy(b, at, from, to) {
    if (!ArrayBuffer.isView(b)) __type('"target" argument', "an instance of Buffer or Uint8Array", b)
    let n = this.length, into = b.byteLength
    at = at === undefined ? 0 : __whole(at, 0)
    if (at < 0) __range("targetStart", ">= 0", at)
    from = from === undefined ? 0 : __whole(from, 0)
    if (from < 0 || from > n) __range("sourceStart", ">= 0 && <= " + n, from)
    to = to === undefined ? n : __whole(to, 0)
    if (to < 0) __range("sourceEnd", ">= 0", to)
    if (to > n) to = n
    if (at >= into || from >= to) return 0
    if (to - from > into - at) to = from + into - at
    new Uint8Array(b.buffer, b.byteOffset, into).set(new Uint8Array(this.buffer, this.byteOffset + from, to - from), at)
    return to - from
  }
  subarray(from, to) {
    let n = this.length, a = from === undefined ? 0 : __clip(from, n), z = to === undefined ? n : __clip(to, n)
    return new Buffer(this.buffer, this.byteOffset + a, z > a ? z - a : 0)
  }
  slice(from, to) { return this.subarray(from, to) }
  fill(v, o, end, e) { return __fill(this, v, o, end, e) }
  indexOf(v, at, e) { return __find(this, v, at, e, true) }
  lastIndexOf(v, at, e) { return __find(this, v, at, e, false) }
  includes(v, at, e) { return __find(this, v, at, e, true) !== -1 }
  write(s, o, n, e) {
    let len = this.length
    if (o === undefined) { o = 0; n = len; e = undefined }
    else if (n === undefined && typeof o === "string") { e = o; o = 0; n = len }
    else {
      __int(o, "offset", len)
      let room = len - o
      if (n === undefined) n = room
      else if (typeof n === "string") { e = n; n = room }
      else { __int(n, "length", len); if (n > room) n = room }
    }
    let k = e ? __enc(e) : 1
    if (k === 0) __unknown(e)
    if (typeof s !== "string") __type("argument", "a string", s)
    return __put(this, s, o, n, k)
  }
${[2, 4, 8].map(swap).join('\n')}
${NUMBERS}
}

let __b8 = new Uint8Array(8), __dv = new DataView(__b8.buffer)

// === errors: Node's names, codes and texts ===
let __fail = (e, code) => { e.code = code; throw e }
let __what = (v) => {
  if (v === null) return "null"
  let t = typeof v
  if (t === "undefined") return t
  if (t === "function") return "function " + v.name
  if (t === "string") { if (v.length > 28) v = v.slice(0, 25) + "..."; return "type string (" + (v.includes("'") ? __quoted(v, '"', true) : "'" + v + "'") + ")" }
  if (t === "number") return "type number (" + (Object.is(v, -0) ? "-0" : v) + ")"
  if (t === "bigint") return "type bigint (" + v + "n)"
  if (t === "object") return Array.isArray(v) ? "an instance of Array" : v instanceof Buffer ? "an instance of Buffer" : "an instance of Object"
  return "type " + t + " (" + String(v) + ")"
}
// The string between quotes, escaped as JSON writes it, or between another quote as Node's inspect does.
// (A program with no JSON of its own has no writer for it.)
let __quoted = (s, q, json) => {
  let hex = (c, w) => { let h = (c + 65536).toString(16).slice(5 - w); return json ? h : h.toUpperCase() }, out = ""
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i)
    out += s[i] === q || c === 92 ? "\\\\" + s[i] : c === 8 ? "\\\\b" : c === 9 ? "\\\\t" : c === 10 ? "\\\\n" : c === 12 ? "\\\\f" : c === 13 ? "\\\\r"
      : c >= 0xd800 && c < 0xe000 && !__paired(s, i, c) ? "\\\\u" + hex(c, 4) : c < 32 ? json ? "\\\\u" + hex(c, 4) : "\\\\x" + hex(c, 2)
      : c >= 127 && c < 160 && !json ? "\\\\x" + hex(c, 2) : s[i]
  }
  return q + out + q
}
let __inspected = (s) => {
  let t = __quoted(s, !s.includes("'") ? "'" : !s.includes('"') ? '"' : !s.includes("\`") && !s.includes("$" + "{") ? "\`" : "'", false)
  return t.length > 128 ? t.slice(0, 128) + "..." : t
}
let __paired = (s, i, c) => c < 0xdc00 ? s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) < 0xe000 : i > 0 && s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) < 0xdc00
let __type = (name, type, v) => __fail(TypeError("The " + name + " must be " + type + ". Received " + __what(v)), "ERR_INVALID_ARG_TYPE")
let __grouped = (s) => { let from = s[0] === "-" ? 1 : 0, out = ""; for (let i = s.length; i > from; i -= 3) out = s.slice(i - 3 > from ? i - 3 : from, i) + (out ? "_" + out : ""); return (from ? "-" : "") + out }
let __shown = (v) => typeof v === "bigint" ? (v > 4294967296n || v < -4294967296n ? __grouped("" + v) : "" + v) + "n"
  : typeof v !== "number" ? "" + v : Object.is(v, -0) ? "-0" : Number.isInteger(v) && Math.abs(v) > 4294967296 ? __grouped("" + v) : "" + v
let __range = (name, range, v) => __fail(RangeError('The value of "' + name + '" is out of range. It must be ' + range + ". Received " + __shown(v)), "ERR_OUT_OF_RANGE")
let __bounds = (name) => __fail(RangeError(name ? '"' + name + '" is outside of buffer bounds' : "Attempt to access memory outside buffer bounds"), "ERR_BUFFER_OUT_OF_BOUNDS")
let __unknown = (e) => __fail(TypeError("Unknown encoding: " + e), "ERR_UNKNOWN_ENCODING")
let __num = (v, name) => { if (typeof v !== "number") __type('"' + name + '" argument', "of type number", v) }
let __int = (v, name, max) => {
  __num(v, name)
  if (!Number.isInteger(v)) __range(name, "an integer", v)
  if (v < 0 || v > max) __range(name, ">= 0 && <= " + max, v)
}
let __size = (v) => { __num(v, "size"); if (!(v >= 0 && v <= 9007199254740991)) __range("size", ">= 0 && <= 9007199254740991", v) }
let __bytes = (v, name) => { if (!(v instanceof Uint8Array)) __type('"' + name + '" argument', "an instance of Buffer or Uint8Array", v) }
// the \`n\` bytes from \`o\` on lie in the buffer
let __in = (b, o, n) => { if (!(o >= 0 && o <= b.length - n && Math.floor(o) === o)) __out(b, o, n) }
let __out = (b, o, n) => {
  let last = b.length - n
  __num(o, "offset")
  if (Math.floor(o) !== o) __range("offset", "an integer", o)
  if (last < 0) __bounds()
  __range("offset", ">= 0 and <= " + last, o)
}
let __width = (n) => {
  if (n === 1 || n === 2 || n === 3 || n === 4 || n === 5 || n === 6) return
  __num(n, "byteLength")
  __range("byteLength", Math.floor(n) !== n ? "an integer" : ">= 1 and <= 6", n)
}

// === encodings, each a number: 1 utf8, 2 utf16le, 3 latin1, 4 ascii, 5 hex, 6 base64, 7 base64url; 0 none ===
let __named = (e) => e === "utf8" || e === "utf-8" ? 1 : e === "ucs2" || e === "ucs-2" || e === "utf16le" || e === "utf-16le" ? 2 : e === "latin1" || e === "binary" ? 3
  : e === "ascii" ? 4 : e === "hex" ? 5 : e === "base64" ? 6 : e === "base64url" ? 7 : 0
let __enc = (e) => { let s = "" + e, k = __named(s); return k ? k : __named(s.toLowerCase()) }
let __utf8 = new TextDecoder("utf-8", { ignoreBOM: true })
let __digit = (c) => c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 71 : c >= 48 && c <= 57 ? c + 4 : c === 43 || c === 45 ? 62 : c === 47 || c === 95 ? 63 : -1
let __hex1 = (c) => c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1

// the bytes the string takes, base64's by its length alone
let __long = (s, k) => {
  let n = s.length
  if (k === 2) return n * 2
  if (k === 3 || k === 4) return n
  if (k === 5) return n >>> 1
  if (k >= 6) {
    if (n && s.charCodeAt(n - 1) === 61) n--
    if (n > 1 && s.charCodeAt(n - 1) === 61) n--
    return Math.floor(n * 3 / 4)
  }
  let len = n
  for (let i = 0; i < n; i++) {
    let c = s.charCodeAt(i)
    if (c > 127) {
      if (c < 2048) len++
      else if (c >= 0xd800 && c < 0xdc00 && i + 1 < n && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) < 0xe000) { len += 2; i++ }
      else len += 2
    }
  }
  return len
}
// The string's bytes from \`o\` on, at most \`max\` of them and no character in part; how many there are.
let __put = (b, s, o, max, k) => (k === 1 ? __putUtf8(b, s, o, o + max) : k === 2 ? __putUtf16(b, s, o, o + max) : k === 5 ? __putHex(b, s, o, o + max)
  : k >= 6 ? __putBase64(b, s, o, o + max) : __putLatin1(b, s, o, o + max)) - o
let __putUtf8 = (b, s, at, end) => {
  let n = s.length
  for (let i = 0; i < n; i++) {
    let c = s.charCodeAt(i)
    if (c < 128) { if (at >= end) break; b[at++] = c }
    else if (c < 2048) { if (at + 2 > end) break; b[at] = 192 | c >> 6; b[at + 1] = 128 | c & 63; at += 2 }
    else {
      let d = c >= 0xd800 && c < 0xdc00 && i + 1 < n ? s.charCodeAt(i + 1) : 0
      if (d >= 0xdc00 && d < 0xe000) {
        if (at + 4 > end) break
        let p = (c - 0xd800 << 10) + d - 0xdc00 + 65536
        b[at] = 240 | p >> 18; b[at + 1] = 128 | p >> 12 & 63; b[at + 2] = 128 | p >> 6 & 63; b[at + 3] = 128 | p & 63
        at += 4; i++
      } else {
        if (at + 3 > end) break
        if (c >= 0xd800 && c < 0xe000) c = 0xfffd
        b[at] = 224 | c >> 12; b[at + 1] = 128 | c >> 6 & 63; b[at + 2] = 128 | c & 63
        at += 3
      }
    }
  }
  return at
}
let __putUtf16 = (b, s, at, end) => {
  for (let i = 0; i < s.length && at + 2 <= end; i++) { let c = s.charCodeAt(i); b[at] = c; b[at + 1] = c >> 8; at += 2 }
  return at
}
let __putLatin1 = (b, s, at, end) => {
  for (let i = 0; i < s.length && at < end; i++) b[at++] = s.charCodeAt(i)
  return at
}
let __putHex = (b, s, at, end) => {
  for (let i = 0; i + 1 < s.length && at < end; i += 2) {
    let hi = __hex1(s.charCodeAt(i)), lo = __hex1(s.charCodeAt(i + 1))
    if (hi < 0 || lo < 0) break
    b[at++] = hi * 16 + lo
  }
  return at
}
let __putBase64 = (b, s, at, end) => {
  let bits = 0, held = 0
  for (let i = 0; i < s.length && at < end; i++) {
    let c = s.charCodeAt(i), v = __digit(c)
    if (c === 61) break
    if (v < 0) continue
    held = held << 6 & 16383 | v
    bits += 6
    if (bits >= 8) { bits -= 8; b[at++] = held >> bits }
  }
  return at
}
let __text = (b, from, to, k) => k === 1 ? __utf8.decode(new Uint8Array(b.buffer, b.byteOffset + from, to - from)) : k === 2 ? __utf16Text(b, from, to)
  : k === 5 ? __hexText(b, from, to) : k >= 6 ? __base64Text(b, from, to, k === 6) : __latin1Text(b, from, to, k === 4 ? 127 : 255)
let __utf16Text = (b, from, to) => { let s = ""; for (let i = from; i + 1 < to; i += 2) s += String.fromCharCode(b[i] | b[i + 1] << 8); return s }
let __latin1Text = (b, from, to, bits) => {
  let high = 0
  for (let i = from; i < to; i++) high |= b[i]
  if (high < 128) return __utf8.decode(new Uint8Array(b.buffer, b.byteOffset + from, to - from))
  let s = ""
  for (let i = from; i < to; i++) s += String.fromCharCode(b[i] & bits)
  return s
}
let __hexText = (b, from, to) => { let s = ""; for (let i = from; i < to; i++) { let c = b[i]; s += "0123456789abcdef"[c >> 4]; s += "0123456789abcdef"[c & 15] } return s }
let __base64Text = (b, from, to, padded) => {
  let set = padded ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/" : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", s = "", i = from
  for (; i + 2 < to; i += 3) { let w = b[i] << 16 | b[i + 1] << 8 | b[i + 2]; s += set[w >> 18]; s += set[w >> 12 & 63]; s += set[w >> 6 & 63]; s += set[w & 63] }
  let left = to - i
  if (left > 0) {
    let w = b[i] << 16 | (left > 1 ? b[i + 1] << 8 : 0)
    s += set[w >> 18]; s += set[w >> 12 & 63]
    if (left > 1) s += set[w >> 6 & 63]
    if (padded) s += left > 1 ? "=" : "=="
  }
  return s
}

// === the members ===
let __ofText = (s, k) => {
  let b = new Buffer(__long(s, k)), n = __put(b, s, 0, b.length, k)
  return n < b.length ? new Buffer(b.buffer, 0, n) : b
}
let __ofList = (list) => {
  let n = +list.length
  if (!(n > 0)) return new Buffer(0)
  let b = new Buffer(n)
  for (let i = 0; i < b.length; i++) b[i] = list[i]
  return b
}
let __order = (a, i, m, b, j, n) => {
  let len = m < n ? m : n
  for (let k = 0; k < len; k++) { let d = a[i + k] - b[j + k]; if (d !== 0) return d < 0 ? -1 : 1 }
  return m < n ? -1 : m > n ? 1 : 0
}
let __whole = (v, d) => { v = +v; return v >= -9007199254740991 && v <= 9007199254740991 ? Math.floor(v) : d }
let __clip = (v, n) => { v = Math.trunc(v); return v < 0 ? (v + n > 0 ? v + n : 0) : v < n ? v : v === v ? n : 0 }
// Where \`find\` (n bytes) stands in \`b\` at or after \`at\`, or at or before it; \`step\` 2 for utf16le, whose units are pairs.
let __seek = (b, find, n, at, forward, step) => {
  let len = step === 2 ? b.length & -2 : b.length, from
  if (at < 0) { from = at + len; if (from < 0) { if (forward || n === 0) from = 0; else return -1 } }
  else if (at + n <= len) from = at
  else if (n === 0) return len
  else if (forward) return -1
  else from = len - 1
  if (n === 0) return from
  if (len === 0 || n > len || forward && from + n > len) return -1
  if (step === 2) { if (n < 2) return -1; n &= -2; from &= -2 }
  let last = len - n
  if (forward) { for (let i = from; i <= last; i += step) { let k = 0; while (k < n && b[i + k] === find[k]) k++; if (k === n) return i } }
  else for (let i = from < last ? from : last; i >= 0; i -= step) { let k = 0; while (k < n && b[i + k] === find[k]) k++; if (k === n) return i }
  return -1
}
let __find = (b, v, at, e, forward) => {
  if (typeof at === "string") { e = at; at = undefined }
  at = +at
  if (at !== at) at = forward ? 0 : b.length
  at = Math.trunc(at > 2147483647 ? 2147483647 : at < -2147483648 ? -2147483648 : at)
  if (typeof v === "number") { __b8[0] = v; return __seek(b, __b8, 1, at, forward, 1) }
  let k = e === undefined ? 1 : __enc(e)
  if (typeof v === "string") { if (k === 0) __unknown(e); let f = __ofText(v, k); return __seek(b, f, f.length, at, forward, k === 2 ? 2 : 1) }
  if (!(v instanceof Uint8Array)) __type('"value" argument', "one of type number or string or an instance of Buffer or Uint8Array", v)
  return __seek(b, v, v.length, at, forward, k === 2 ? 2 : 1)
}
let __fill = (b, v, o, end, e) => {
  let n = b.length
  if (typeof v === "string") {
    if (o === undefined || typeof o === "string") { e = o; o = 0; end = n }
    else if (typeof end === "string") { e = end; end = n }
    let k = e === undefined || e === null || e === "" ? 1 : __enc(e)
    if (k === 0) { if (typeof e !== "string") __type('"encoding" argument', "of type string", e); __unknown(e) }
    __span(o, end, n)
    end = end === undefined ? n : end
    if (o >= end) return b
    if (v.length === 0) return b.__set(0, o, end)
    let f = __ofText(v, k)
    if (f.length === 0) __fail(TypeError("The argument 'value' is invalid. Received " + __inspected(v)), "ERR_INVALID_ARG_VALUE")
    return __tile(b, f, o, end)
  }
  if (o === undefined) { o = 0; end = n }
  else { __span(o, end, n); end = end === undefined ? n : end }
  if (o >= end) return b
  if (v instanceof Uint8Array) {
    if (v.length === 0) __fail(TypeError("The argument 'value' is invalid. Received " + (v instanceof Buffer ? "<Buffer >" : "Uint8Array(0) []")), "ERR_INVALID_ARG_VALUE")
    return __tile(b, v, o, end)
  }
  return b.__set(typeof v === "number" ? v : v >>> 0, o, end)
}
let __span = (o, end, n) => { __int(o, "offset", 9007199254740991); if (end !== undefined) __int(end, "end", n) }
let __tile = (b, f, o, end) => { let n = f.length; for (let i = o, k = 0; i < end; i++) { b[i] = f[k]; if (++k === n) k = 0 } return b }

/** \`new Buffer(…)\` and \`Buffer(…)\` of a program (Node's DEP0005): a size, or what \`Buffer.from\` takes. */
export let __buffer = (v, e, n) => typeof v !== "number" ? Buffer.from(v, e, n)
  : typeof e === "string" ? __type('"string" argument', "of type string", v) : Buffer.alloc(v)
`
