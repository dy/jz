/**
 * Where an access points, and whether two may touch the same bytes: one reader of a load's
 * or a store's address for every pass.
 *
 * An address reads as a sum, `k + Σ scale·atom`: every constant it adds folded into `k`
 * (the memarg's offset too), every `i32.shl` or `i32.mul` by a constant a scale, a tee as
 * the value it carries, an `i32.sub` an add of the negated term. An atom is what the sum
 * cannot open: a local, a global, a box's pointer (`i32.wrap_i64` of the box's bits,
 * masked or not, which is the box's own atom), or an operation of no add over atoms of
 * its own. The low word of an i64 is read as a word: of a sum or a difference, the sum or
 * the difference of the low words; masked to its low word, the low word itself. The terms
 * are kept by the atom's key, so two addresses that are equal compare equal whatever the
 * order of their adds or the tee and the copy that carry them.
 *
 * Three more readings of the same sum: `index` reads it whole, what it cannot open (a load,
 * a call) an atom of its own form, for two indices evaluated at one point (a test where a
 * loop opens); `byCounter` reads it along a loop's counter, the counter's scale and the
 * terms that hold over the loop; `resolve` writes out the subtree a reader reads, its
 * definitions in place, for a pass that writes the address elsewhere.
 *
 * A reader knows its locals: `look(node)` answers a `local.get` or a `global.get` with
 *   undefined   the name stands as itself
 *   a string    it stands as that atom (a version of a local: `$x@3`; a root: `r:$p`; a
 *               number no buffer comes from: `n:…`)
 *   { e, look, token }  it is what `e` computes, read with `look` (a definition, where it
 *               ran), or the atom `token` where `e` is no register arithmetic
 *   { sum }     it is that sum (what the reader solved it to)
 *   null        the reader cannot say (a local written between the two accesses)
 *
 * What an access touches (`mayAlias`): the emitter's mark where it left one
 * (src/ir/mem-alias.js: an array's elements by allocation cell, an object's fields by slot
 * and layout, a typed array's elements, a header's word, the cell of a variable closures
 * share); bytes, where two accesses have one sum but its constant (a slot's eight bytes
 * against a word four further); a header word against a payload store of a wide type, which
 * jz never writes a header with (HEADER_STORE_FREE); buffers a reader proved apart (a root
 * each, `r:…`, of `distinct`); two constant addresses by their bytes. Anything else may
 * touch anything.
 *
 * Where a function's buffers start (`roots`), read off its writes in one walk with the
 * compile's facts (`fn.distinctParams`, `fn.arrayParams`, the module bindings holding
 * buffers of their own, the globals no code writes after start): the roots proved distinct
 * allocations, the one root an address is computed from, whether a local holds an
 * allocation's start, and the locals that copy a settled global.
 *
 * @module optimize/address
 */
import { cloneIR } from '../ir.js'
import { nodeKey, walkAst } from '../ast.js'
import { LAYOUT } from '../../layout.js'
import { PURE_LICM_OPS } from './op-sets.js'

const isArr = Array.isArray
const MEMOP = /^(i32|i64|f32|f64|v128)\.(load|store)(8|16|32)?(_[su])?$/
const WIDTH = { 8: 1, 16: 2, 32: 4 }

/** A load or a store as its parts: { op, store, bytes, off, ai (the address's index), addr, val },
 *  or null. An access of another form (a lane's, an atomic's) reads as up to 16 bytes, and as a
 *  store where it may write. */
export const memop = (n) => {
  if (!isArr(n) || typeof n[0] !== 'string' || !/\.(load|store|atomic)/.test(n[0])) return null
  const m = MEMOP.exec(n[0])
  let i = 1, off = 0
  while (typeof n[i] === 'string' || typeof n[i] === 'number') { if (typeof n[i] === 'string' && n[i].startsWith('offset=')) off += Number(n[i].slice(7)); i++ }
  const store = m ? m[2] === 'store' : /store|rmw/.test(n[0])
  const bytes = !m ? 16 : m[3] ? WIDTH[m[3]] : m[1] === 'v128' ? 16 : m[1][1] === '3' ? 4 : 8
  return { op: n[0], store, bytes, off, ai: i, addr: n[i], val: store ? n[i + 1] : undefined }
}

/** The stores of an element's payload: jz writes every array and typed header word with
 *  `i32.store` (under JZ_DEBUG_INVARIANTS every effects solve checks each wide store it reads,
 *  `headerStore`), and a payload store lands inside its own allocation (the bounds a store
 *  is emitted under), so these never change a header. */
export const HEADER_STORE_FREE = new Set(['f64.store', 'f32.store', 'i64.store', 'v128.store'])
/** Whether store `n` may write a header word: the bytes it writes, below the pointer its
 *  address steps back from (`X - k`, `X + -k`), reach the length at -8 or the forward word at
 *  -4. (The allocator writes a header ahead of the pointer it returns with word stores,
 *  `__alloc_hdr`; a sum of a base and an index less a constant, a stack's top or a row walked
 *  down in lanes, steps back from no pointer.) */
export const headerStore = (n) => {
  const m = memop(n), a = m && m.addr
  if (isArr(a) && isArr(a[1]) && a[1][0] === 'i32.add' && a[1].some(x => isArr(x) && (x[0] === 'i32.shl' || x[0] === 'i32.mul' || x[0] === 'i32.sub'))) return false
  const k = isArr(a) && a.length === 3 ? wordOf(a[2]) : null
  const at = k == null ? null : a[0] === 'i32.sub' ? m.off - k : a[0] === 'i32.add' && k < 0 ? m.off + k : null
  return at != null && at < 0 && at + m.bytes > -8
}

/** The word an `(i32.const v)` spells, v a number or a decimal or hex literal with its sign; null for any other node. */
export const wordOf = (n) => {
  if (!isArr(n) || n[0] !== 'i32.const' || n.length !== 2) return null
  const v = n[1]
  if (typeof v === 'number') return Number.isInteger(v) ? v | 0 : null
  if (typeof v !== 'string' || !WORD.test(v)) return null
  return (v[0] === '-' ? -Number(v.slice(1)) : Number(v[0] === '+' ? v.slice(1) : v)) | 0
}
const WORD = /^[-+]?(?:0x[0-9a-f]+|\d+)$/i

/** A constant i32 subtree's value, folding the arithmetic jz leaves in a constant index; NaN when it is not one. */
export const constOf = (n) => {
  if (!isArr(n)) return NaN
  if (n[0] === 'i32.const') return wordOf(n) ?? NaN
  if (n.length !== 3) return NaN
  const a = constOf(n[1]), b = constOf(n[2])
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN
  switch (n[0]) {
    case 'i32.add': return (a + b) | 0
    case 'i32.sub': return (a - b) | 0
    case 'i32.mul': return Math.imul(a, b)
    case 'i32.shl': return a << (b & 31)
  }
  return NaN
}

const isMask = (n) => isArr(n) && n[0] === 'i64.const' && Number(n[1]) === LAYOUT.OFFSET_MASK
/** The box a pointer is read out of, `(i32.wrap_i64 (i64.and (i64.reinterpret_f64 X) MASK))` or the
 *  unmasked wrap of its bits: X, or null. */
export const unbox = (e) => {
  if (!isArr(e) || e[0] !== 'i32.wrap_i64' || e.length !== 2) return null
  let b = e[1]
  if (isArr(b) && b[0] === 'i64.and' && b.length === 3 && isMask(b[2])) b = b[1]
  return isArr(b) && b[0] === 'i64.reinterpret_f64' && b.length === 2 ? b[1] : null
}
// (the low word of a box's bits a local or a global holds as an i64: `(i32.wrap_i64 X)`, masked or not)
const bitsOf = (e) => {
  if (!isArr(e) || e[0] !== 'i32.wrap_i64' || e.length !== 2) return null
  let b = e[1]
  if (isArr(b) && b[0] === 'i64.and' && b.length === 3 && isMask(b[2])) b = b[1]
  return isArr(b) && (b[0] === 'local.get' || b[0] === 'global.get') ? b : null
}

/** The bits of an `i64.const`, or null. */
export const constBits = n => {
  if (!isArr(n) || n[0] !== 'i64.const') return null
  const v = n[1]
  try { return BigInt.asUintN(64, typeof v === 'string' ? BigInt(v.replace(/_/g, '')) : BigInt(v)) } catch { return null }
}
const F64 = new Float64Array(1), F64_WORDS = new Int32Array(F64.buffer)
/** A constant's two words, low then high, or null: an f64's by its bits, a NaN's by its payload, spelled with its exponent
 *  (the emitter's `nan:0x7FF8…`) or without (watr's `nan:0x8…`). */
export const wordsOf = (n) => {
  const op = n[0], v = n[1]
  if (n.length !== 2) return null
  if (op === 'i32.const') { const w = wordOf(n); return w == null ? null : [w, 0] }
  if (op === 'i64.const') { const b = constBits(n); return b == null ? null : [Number(BigInt.asIntN(32, b)), Number(BigInt.asIntN(32, b >> 32n))] }
  if (op !== 'f64.const') return null
  if (typeof v === 'string' && v.startsWith('nan:0x')) { const h = v.slice(6); return [parseInt(h.slice(-8), 16) | 0, parseInt(h.slice(0, -8) || '0', 16) | 0x7ff00000] }
  const x = typeof v === 'number' ? v : Number(v)
  if (x !== x) return null
  F64[0] = x
  return [F64_WORDS[0], F64_WORDS[1]]
}
const LOW = 0xFFFFFFFFn
/** The word `(i32.wrap_i64 X)` reads where X widens a word and adds only high bits: X
 *  `(i64.extend_i32_u w)` or `(i64.extend_i32_s w)`, or an `i64.or` of one with a literal
 *  whose low word is zero (a box made of a pointer and its tag), under any `i64.and` whose
 *  literal keeps the low word whole: w, or null. The low word of each is w's bits. */
export const wordOf64 = (e) => {
  if (!isArr(e) || e[0] !== 'i32.wrap_i64' || e.length !== 2) return null
  let x = e[1]
  while (isArr(x) && x[0] === 'i64.and' && x.length === 3) {
    const m = constBits(x[2]) ?? constBits(x[1])
    if (m == null || (m & LOW) !== LOW) return null
    x = constBits(x[2]) != null ? x[1] : x[2]
  }
  if (isArr(x) && x[0] === 'i64.or' && x.length === 3) {
    const k = constBits(x[1]) ?? constBits(x[2])
    if (k == null || (k & LOW) !== 0n) return null
    x = constBits(x[1]) != null ? x[2] : x[1]
  }
  return isArr(x) && (x[0] === 'i64.extend_i32_u' || x[0] === 'i64.extend_i32_s') && x.length === 2 ? x[1] : null
}

// The operations an atom may be made of: register arithmetic, no load or call.
const PURE = new Set(['i32.and', 'i32.or', 'i32.xor', 'i32.shr_u', 'i32.shr_s', 'i32.wrap_i64', 'i32.mul', 'i32.shl',
  'i64.and', 'i64.or', 'i64.shl', 'i64.shr_u', 'i64.reinterpret_f64', 'i64.extend_i32_u', 'i64.const', 'f64.const'])
// The operations whose answer is a number no buffer is: a float's arithmetic, a truncation, a
// test (an index, an answer). An atom of one is `n:`, no root, whatever it was computed from.
// (Never a float's load: it reads memory, which a store may change between two reads of it.)
const NUMBER = /^(?:(?:i32|i64)\.trunc(?:_sat)?_f(?:32|64)_[su]|[if](?:32|64)\.(?:eqz?|ne|[lg][te](?:_[su])?)|i32\.(?:clz|ctz|popcnt)|f(?:32|64)\.(?!reinterpret|load)\w+)$/
let fresh = 0

const add = (into, key, scale, node) => {
  const t = into.get(key), s = ((t ? t.scale : 0) + scale) | 0
  if (s) into.set(key, { scale: s, node: t ? t.node : node }); else into.delete(key)
}
const scaled = (lin, c) => {
  const terms = new Map()
  for (const [key, t] of lin.terms) add(terms, key, Math.imul(t.scale, c), t.node)
  return { k: Math.imul(lin.k, c), terms }
}
const sum = (a, b, sign = 1) => {
  const terms = new Map(a.terms)
  for (const [key, t] of b.terms) add(terms, key, Math.imul(t.scale, sign), t.node)
  return { k: (a.k + Math.imul(b.k, sign)) | 0, terms }
}
const atom = (key, node) => ({ k: 0, terms: new Map([[key, { scale: 1, node }]]) })

/**
 * The sum an i32 subtree computes, `{ k, terms }` (terms: an atom's key → { scale, node }),
 * read with `look`; null where a load, a call or a local the reader cannot say stands in it.
 */
export const linear = (n, look = null, depth = 0) => read(n, look, depth, false, { m: null })
/**
 * The sum an i32 subtree computes at one point of the program, as linear reads it but whole:
 * what linear cannot open (a load, a call, a division, a local the reader cannot say) is an
 * atom of its own form, equal to the same form read at that point. Two such sums compare two
 * indices evaluated together (a test of two addresses where a loop opens), never two accesses
 * memory may change between.
 */
export const index = (n, look = null) => read(n, look, 0, true, { m: null })
// (an operand's form, a tee written as the read of its local: one value whichever carries it)
const form = (n) => !isArr(n) ? n : n[0] === 'local.tee' && n.length === 3 ? ['local.get', n[1]] : n.map(form)
// (`tees.m`: the locals the subtree has written so far, each with the sum it wrote, null for one the reader did not
// follow: what is evaluated after a tee reads that, `(i32.add (local.tee $p X) (i32.shl (local.get $p) 2))`)
const lose = (n, tees) => walkAst(n, { enter: (x) => { if (x[0] === 'local.tee' || x[0] === 'local.set') (tees.m ??= new Map()).set(x[1], null) } })
const opaque = (n, tees) => { lose(n, tees); return atom('o:' + nodeKey(form(n)), n) }
const read = (n, look, depth, whole, tees) => {
  if (!isArr(n)) return null
  if (depth > 24) return whole ? opaque(n, tees) : null
  const op = n[0]
  if (op === 'i32.const') { const k = wordOf(n); return k !== null ? { k, terms: new Map() } : whole ? opaque(n, tees) : null }
  if (op === 'local.tee') {
    if (typeof n[1] !== 'string') return null
    const v = read(n[2], look, depth + 1, whole, tees)
    ;(tees.m ??= new Map()).set(n[1], v)
    return v
  }
  if (op === 'local.get' || op === 'global.get') {
    if (typeof n[1] !== 'string') return null
    if (op === 'local.get' && tees.m?.has(n[1])) { const v = tees.m.get(n[1]); return v ? { k: v.k, terms: new Map(v.terms) } : whole ? opaque(n, tees) : null }
    const r = look ? look(n) : undefined
    if (r === null) return whole ? opaque(n, tees) : null
    if (r === undefined) return atom((op === 'local.get' ? 'l:' : 'g:') + n[1], n)
    if (typeof r === 'string') return atom(r, n)
    if (r.sum) return { k: r.sum.k, terms: new Map(r.sum.terms) }
    return read(r.e, r.look, depth + 1, whole, { m: null }) ?? (r.token ? atom(r.token, n) : null)
  }
  if ((op === 'i32.add' || op === 'i32.sub') && n.length === 3) {
    const a = read(n[1], look, depth + 1, whole, tees), b = a && read(n[2], look, depth + 1, whole, tees)
    return b && sum(a, b, op === 'i32.add' ? 1 : -1)
  }
  if ((op === 'i32.shl' || op === 'i32.mul') && n.length === 3) {
    const c = constOf(n[2]), d = op === 'i32.mul' && Number.isNaN(c) ? constOf(n[1]) : NaN
    const by = !Number.isNaN(c) ? (op === 'i32.shl' ? 1 << (c & 31) : c) : d
    if (!Number.isNaN(by)) { const x = read(Number.isNaN(c) ? n[2] : n[1], look, depth + 1, whole, tees); return x && scaled(x, by) }
  }
  // (a box made of a word and read back is that word; the low word of an i64 sum, the sum of
  // the low words)
  const word = wordOf64(n)
  if (word) return read(word, look, depth + 1, whole, tees)
  const wide = op === 'i32.wrap_i64' && n.length === 2 && isArr(n[1]) && n[1].length === 3 ? n[1] : null
  if (wide && (wide[0] === 'i64.add' || wide[0] === 'i64.sub')) {
    const a = read(['i32.wrap_i64', wide[1]], look, depth + 1, whole, tees), b = a && read(['i32.wrap_i64', wide[2]], look, depth + 1, whole, tees)
    return b && sum(a, b, wide[0] === 'i64.add' ? 1 : -1)
  }
  if (op === 'i32.wrap_i64' && constBits(n[1]) != null) return { k: Number(BigInt.asIntN(32, constBits(n[1]))), terms: new Map() }
  // a box's pointer: the box's own atom, read through what the reader knows of it (`p:`, of
  // the box's f64; `q:`, of bits held as an i64, which may be no box: never a header)
  const box = unbox(n), bits = box ? null : bitsOf(n)
  if (box || bits) {
    const x = box || bits
    const r = isArr(x) && (x[0] === 'local.get' || x[0] === 'global.get') ? read(x, look, depth + 1, false, tees) : null
    const one = r && r.k === 0 && r.terms.size === 1 && [...r.terms.values()][0].scale === 1 ? [...r.terms.keys()][0] : null
    return one ? atom((box ? 'p:' : 'q:') + one, n) : whole ? opaque(n, tees) : null
  }
  // (the low word of an i64 masked to its low word is the low word of the i64: a field read
  // unboxes a record's pointer without the mask its store spells, and both name one base)
  if (lowMasked(n)) return read(['i32.wrap_i64', n[1][1]], look, depth + 1, whole, tees)
  const number = NUMBER.test(op)
  if (!number && !PURE.has(op)) return whole ? opaque(n, tees) : null
  // an operation of no add: one atom, keyed by what its operands are (a number of operands no
  // one can say is an atom of its own, equal to no other)
  const parts = [op]
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (!isArr(c)) { parts.push(String(c)); continue }
    if (c[0].endsWith('.const')) { parts.push(nodeKey(c)); continue }
    const x = read(c, look, depth + 1, whole, tees)
    if (!x) { if (number) lose(n, tees); return number ? atom('n:#' + fresh++, n) : null }
    parts.push(keyOf(x))
  }
  return atom((number ? 'n:(' : '(') + parts.join(' ') + ')', n)
}
/** `a − b`, two sums. */
export const difference = (a, b) => sum(a, b, -1)

/** A sum's terms, written in one order: the key two equal sums share (the constant apart). */
export const termsKey = (lin) => [...lin.terms].map(([key, t]) => t.scale + '*' + key).sort().join('+')
/** The whole sum's key, its constant included. */
export const keyOf = (lin) => termsKey(lin) + '#' + lin.k

/**
 * What `n` computes as a loop's counter `iv` moves: `{ c, k, key }`, c the counter's scale, k
 * the constant, key the other terms' (termsKey), each of which holds over the loop. A local of
 * `defs` (an index temporary, an address tee) is the value it is defined to; any other local of
 * `writes` (those the loop writes) the reader cannot say. Null where `n` reads one, a load or a
 * call, or reads the counter other than as a term of its sum (`i & 7`).
 */
export const byCounter = (n, iv, writes, defs = null) => {
  const look = (x) => x[0] !== 'local.get' ? undefined : x[1] === iv ? STEP
    : defs?.has(x[1]) ? { e: defs.get(x[1]), look } : writes.has(x[1]) ? null : undefined
  const lin = linear(n, look)
  if (!lin) return null
  let c = 0
  const rest = { k: lin.k, terms: new Map() }
  for (const [key, t] of lin.terms) {
    if (key === STEP) c = t.scale
    else if (key.includes(STEP) || key.includes('n:#')) return null
    else rest.terms.set(key, t)
  }
  return { c, k: lin.k, key: termsKey(rest) }
}
const STEP = 'iv:'

const lowMasked = (n) => {
  if (!isArr(n) || n[0] !== 'i32.wrap_i64' || n.length !== 2 || !isArr(n[1]) || n[1][0] !== 'i64.and' || n[1].length !== 3) return false
  const m = constBits(n[1][2])
  return m != null && (m & LOW) === LOW
}
/**
 * The subtree `n` computes as `look` reads it, for a pass that writes the address elsewhere (a
 * store sunk past its loop) or reads it as written: a local the reader defines stands as its
 * definition, read with the definition's reader; one it reads as an atom `l:$y` as
 * `(local.get $y)` (a token `l:$x@k`, a definition of no register arithmetic, as the local
 * `$x@k`, which linear reads back as that token); a tee as its value; the low word of an i64
 * masked to its low word as the i64's. Null where the reader cannot say a local, or where
 * anything but register arithmetic stands in it.
 */
export const resolve = (n, look = null, depth = 0, tees = { m: null }) => {
  if (!isArr(n) || depth > 16) return null
  const op = n[0]
  if (op === 'local.tee') {
    const v = typeof n[1] === 'string' ? resolve(n[2], look, depth, tees) : null
    ;(tees.m ??= new Map()).set(n[1], v)
    return v
  }
  if (op === 'local.get' || op === 'global.get') {
    if (typeof n[1] !== 'string') return null
    if (op === 'local.get' && tees.m?.has(n[1])) return cloneIR(tees.m.get(n[1]))
    const r = look ? look(n) : undefined
    if (r === undefined) return n
    const named = (s) => typeof s === 'string' && s.startsWith('l:') ? ['local.get', s.slice(2)] : null
    if (r === null || typeof r === 'string' || r.sum) return named(r)
    return (r.e && resolve(r.e, r.look, depth + 1)) ?? named(r.token)
  }
  if (lowMasked(n)) return resolve(['i32.wrap_i64', n[1][1]], look, depth, tees)
  // (a sum's adds and its atoms' register arithmetic: no load, which memory may change between
  // the accesses a pass compares, no call)
  if (!PURE.has(op) && op !== 'i32.add' && op !== 'i32.sub' && op !== 'i32.const') return null
  const out = [op]
  for (let i = 1; i < n.length; i++) {
    if (!isArr(n[i])) { out.push(n[i]); continue }
    const r = resolve(n[i], look, depth, tees)
    if (!r) return null
    out.push(r)
  }
  return out
}

const holdsWrite = (n) => isArr(n) && (n[0] === 'local.tee' || n[0] === 'local.set' || n.some((c, i) => i > 0 && holdsWrite(c)))
/** An address as it stands once it has run, for a reader whose `look` is of that time: a tee the read of its
 *  local, which holds what it wrote. Null where a local the address read was written after the read. */
export const evaluated = (n) => {
  if (!holdsWrite(n)) return n
  const reads = new Set()
  let lost = false
  // (`within` a tee's value: what is read there is the tee's local now)
  const at = (x, within) => {
    if (!isArr(x)) return x
    if (x[0] === 'local.get') { if (!within) reads.add(x[1]); return x }
    const tee = x[0] === 'local.tee' && x.length === 3, out = x.map((c, i) => i ? at(c, within || tee) : c)
    if ((tee || x[0] === 'local.set') && reads.has(x[1])) lost = true
    if (!tee) return out
    if (!within) reads.add(x[1])
    return ['local.get', x[1]]
  }
  const out = at(n, false)
  return lost ? null : out
}

/**
 * An access through `look` (or the subtree `pre` resolves its address to, read as it
 * stands): memop's parts and the address as `key + at`, `key` the sum's
 * terms (null where the reader cannot say) and `at` every constant with the memarg's,
 * the bytes touched [at, at + bytes); `mem` the emitter's mark, `root` the one root atom a
 * reader named (`r:…`), `header` a word at -8 or -4 of a box's pointer.
 */
export const addressOf = (n, look = null, pre = null) => {
  const m = memop(n)
  if (!m) return null
  const src = pre ? pre(m.addr) : m.addr
  return accessAt(m, src && linear(src, look), n.mem)
}
/** An access of memop's parts `m` at the sum `lin` (null: one a reader cannot say) plus `m.off`, marked `mem`. */
export const accessAt = (m, lin, mem) => {
  if (!lin) return { ...m, key: null, at: m.off, lin: null, mem, root: null, header: false }
  const at = lin.k + m.off
  const root = rootOf(lin)
  let ptr = false
  for (const [key, t] of lin.terms) if (t.scale === 1 && key.startsWith('p:')) ptr = true
  return { ...m, key: termsKey(lin), at, lin, mem, root, header: ptr && lin.terms.size === 1 && at >= -8 && at < 0 }
}
/** The one root (`r:…`, a reader's, under a box's pointer or not) a sum offsets, every other term
 *  an index (a multiple, a mask, a number of no buffer), or null. */
export const rootOf = (lin) => {
  if (!lin) return null
  let root = null
  for (const [key, t] of lin.terms) {
    const r = key.startsWith('p:r:') ? key.slice(2) : key
    if (r.startsWith('r:')) { if (t.scale !== 1 || root) return null; root = r }
    else if (t.scale === 1 && !r.startsWith('n:') && !r.startsWith('(i32.and ')) return null
  }
  return root
}

/** Whether two accesses of one sum overlap by their bytes; null where their sums differ or a reader could not say. */
export const overlaps = (a, b) => a.key == null || b.key == null || a.key !== b.key ? null : a.at < b.at + b.bytes && b.at < a.at + a.bytes

/** A function's loads and stores and how many of them carry the emitter's mark: a step that
 *  rebuilds an access carries its mark over (ir/coerce.js carry), so under JZ_DEBUG_INVARIANTS one that
 *  leaves fewer marked than it found, beyond the accesses it removed, fails (optimize/driver.js). */
export const markCount = (fn) => {
  let accesses = 0, marked = 0
  const walk = (n) => {
    if (!isArr(n)) return
    if (typeof n[0] === 'string' && MEMOP.test(n[0])) { accesses++; if (n.mem != null) marked++ }
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  walk(fn)
  return { accesses, marked }
}

const layoutsOf = (m) => m.slice(m.indexOf(':') + 1).split(',')
/** Whether two marks (a node's `mem`) may name the same bytes: never two of two kinds, no two of which are one allocation's. */
export const marksMeet = (a, b) => {
  if (a == null || b == null) return true
  if (a[0] !== b[0]) return false
  if (a[0] === 'e') {
    // (one cell; two literal indices meet only as one: elements of one array or of two allocations)
    const ka = a.indexOf('@'), kb = b.indexOf('@')
    if ((ka < 0 ? a : a.slice(0, ka)) !== (kb < 0 ? b : b.slice(0, kb))) return false
    return ka < 0 || kb < 0 || a === b
  }
  if (a === 't' || a === 'h') return true
  // (two variables of one function: two cells)
  if (a[0] === 'c') return a === b || a.slice(0, a.indexOf(':')) !== b.slice(0, b.indexOf(':'))
  if (a.slice(0, a.indexOf(':')) !== b.slice(0, b.indexOf(':'))) return false
  const lb = new Set(layoutsOf(b))
  return layoutsOf(a).some(s => lb.has(s))
}

/** Whether accesses `a` and `b` (addressOf's) may touch the same bytes; `distinct` the roots a reader proved apart. */
export const mayAlias = (a, b, distinct = null) => {
  if (!marksMeet(a.mem, b.mem)) return false
  const o = overlaps(a, b)
  if (o !== null) return o
  if (a.header && b.store && HEADER_STORE_FREE.has(b.op) || b.header && a.store && HEADER_STORE_FREE.has(a.op)) return false
  if (distinct && a.root && b.root && a.root !== b.root && distinct.has(a.root) && distinct.has(b.root)) return false
  return true
}

// ---- Where a function's buffers start ----

/**
 * Where `fn`'s buffers start, read off its writes as they stand when asked (one walk), with the
 * facts of the compile: `fn.distinctParams` (typed-array parameters every caller passes fresh,
 * plan/literals.js), `fn.arrayParams` (parameters every caller hands an array), `fresh` (the
 * module bindings that hold only buffers of their own, by name) and `settled` (whether no code
 * writes a global after start, optimize/globals.js settledGlobal):
 *   distinct      the roots proved pairwise distinct allocations, `has(root)`: a parameter of
 *                 `fn.distinctParams`, a binding of `fresh` as `global $g`; null for none
 *   rootOf(addr)  the one root an address subtree is computed from (a parameter, a binding of
 *                 `fresh`) through pure arithmetic and locals written once, or null: where
 *                 `distinct` is, or a local written more than once, a load, a call or another
 *                 global stands in it. A constant adds no root, nor does a local only constants
 *                 and its own value write (a counter), nor, with `fresh`, a float, a test or a
 *                 float's integer (an element index): a root reaches an address as a word, or
 *                 as the bits of the box that holds it
 *   pointer(name) whether local `name` holds an allocation's start: a parameter of
 *                 `fn.arrayParams` every write of which is one too, or another local every
 *                 write of which decodes a box's pointer, is the allocator's answer or a
 *                 pointer's own offset, or copies such a local; never an offset from one, nor a
 *                 parameter that arrives as anything else
 *   copies        the locals every write of which copies one settled global `fn` never sets,
 *                 each to that `global.get`: the local holds the global's value wherever it is
 *                 read. A function that sets the global (the start function) may copy it
 *                 before its own set and read the copy after, a stale one; the globals are
 *                 constants where the assembly declares them with theirs
 *                 (wat/assemble/start-fn.js hoistConstGlobalInits)
 */
export const roots = (fn, fresh = null, settled = null) => {
  const writes = new Map(), params = new Set(), sets = new Set()
  walkAst(fn, { enter: n => {
    if (n[0] === 'param' && typeof n[1] === 'string') params.add(n[1])
    else if (n[0] === 'global.set' && typeof n[1] === 'string') sets.add(n[1])
    else if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') (writes.get(n[1]) ?? writes.set(n[1], []).get(n[1])).push(n[2])
  } })
  const own = fn.distinctParams || null
  // (asked a name at a time: the list of a program's arrays is no fact of a function that names none of them)
  const distinct = !fresh ? own : { has: (base) => !!own && own.has(base) || base.startsWith('global ') && fresh.has(base.slice(7)) }
  return {
    distinct,
    rootOf: distinct ? rootIn(writes, params, fresh) : () => null,
    pointer: pointerIn(fn.arrayParams, writes, params),
    copies: settled ? copiesIn(writes, params, sets, settled) : new Map(),
  }
}

const NUMERIC_INDEX = /^(i32|i64)\.trunc(_sat)?_f64_[su]$/, TEST_OP = /^[if](32|64)\.(eqz?|ne|[lg][te](_[su])?)$/
const rootIn = (writes, params, fresh) => {
  // (a local only constants and its own prior value write: a number)
  const recurrence = (n, name) => {
    if (!isArr(n)) return true
    if (n[0].endsWith('.const')) return true
    if (n[0] === 'local.get') return n[1] === name
    if (!PURE_LICM_OPS.has(n[0])) return false
    for (let i = 1; i < n.length; i++) if (!recurrence(n[i], name)) return false
    return true
  }
  return addr => {
    const found = new Set(), seen = new Set()
    let bad = false
    const visit = (n, parent) => {
      if (bad || !isArr(n)) return
      const op = n[0]
      if (op.endsWith('.const')) return
      if (fresh && (NUMERIC_INDEX.test(op) || TEST_OP.test(op) || (op.startsWith('f64.') && parent !== 'i64.reinterpret_f64'))) return
      if (op === 'local.get') {
        const name = n[1]
        if (params.has(name)) { found.add(name); return }
        const values = writes.get(name)
        if (!values || values.every(v => recurrence(v, name))) return
        // (a parameter written in one place and a literal address in another may be either buffer)
        if (values.length !== 1 || seen.has(name)) { bad = true; return }
        seen.add(name)
        visit(values[0], parent)
        seen.delete(name)
        return
      }
      if (op === 'global.get') { if (fresh?.has(n[1])) found.add(`global ${n[1]}`); else bad = true; return }
      // (a conversion the emitter stages in a value block: every statement's origins, as the result's)
      if (op !== 'block' && op !== 'result' && op !== 'local.set' && op !== 'local.tee' && !PURE_LICM_OPS.has(op)) { bad = true; return }
      for (let i = 1; i < n.length; i++) visit(n[i], op)
    }
    visit(addr, null)
    return !bad && found.size === 1 ? [...found][0] : null
  }
}

// (an allocation's payload is where its pointer points: module/core.js __alloc_hdr, core/bare.js)
const POINTER_CALLS = new Set(['$__ptr_offset', '$__ptr_offset_fwd', '$__alloc', '$__alloc_hdr', '$__alloc_hdr_n'])
const pointerIn = (arrayParams, writes, params) => {
  const known = new Map()
  const value = n => {
    if (!isArr(n)) return false
    if (n[0] === 'local.get') return local(n[1])
    if (n[0] === 'local.tee') return value(n[2])
    if (n[0] === 'select') return value(n[1]) && value(n[2])
    if (n[0] === 'call') return POINTER_CALLS.has(n[1])
    if (n[0] === 'if') return n.slice(1).filter(c => isArr(c) && (c[0] === 'then' || c[0] === 'else')).every(arm => arm.length === 2 && value(arm[1]))
    return unbox(n) != null
  }
  const local = name => {
    if (known.has(name)) return known.get(name)
    known.set(name, false)   // (a cycle of copies proves nothing)
    const w = writes.get(name)
    const is = arrayParams?.has(name) ? !w || w.every(value) : !params.has(name) && !!w && w.every(value)
    known.set(name, is)
    return is
  }
  return local
}

const copiesIn = (writes, params, sets, settled) => {
  const out = new Map()
  for (const [local, values] of writes) {
    if (params.has(local)) continue
    let g
    for (const v of values) { const h = isArr(v) && v[0] === 'global.get' && typeof v[1] === 'string' ? v[1] : null; g = g === undefined || g === h ? h : null }
    if (g && !sets.has(g) && settled(g)) out.set(local, ['global.get', g])
  }
  return out
}
