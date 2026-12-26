/**
 * A constant some of whose low bits alone are read is spelled as the word nearest zero that
 * holds them. `Math.imul(k, 0x9e3779b1) & 16383`, a hash into a table of 2^14 slots, reads 14
 * bits of the product, which the 14 low bits of the multiplier make: -1615. arm64 builds a
 * word of 32 bits in two instructions and one of 16 in one, and V8 builds it where it is used,
 * every round of a loop; the module holds two bytes for five.
 *
 * What reads the low bits alone: a mask, a shift left by a constant (its top bits leave the
 * word), a store of a byte or a halfword, a sign extension of one. The low bits of a sum, a
 * difference, a product, an `^`, `|` or `&` are made of its operands' low bits, and those of a
 * shift left of fewer of them, so the reader's width goes down through them to each constant,
 * and a mask that keeps every bit read is idle. A value kept in a local is read whole.
 *
 * Trees are rebuilt, never written in place: a subtree may stand at two places.
 *
 * @module optimize/low-bits
 */
import { carry } from './address.js'

const isArr = Array.isArray
const RING = new Set(['i32.add', 'i32.sub', 'i32.mul', 'i32.xor', 'i32.or'])
const STORES = new Map([['i32.store8', 8], ['i32.store16', 16]])
const EXTENDS = new Map([['i32.extend8_s', 8], ['i32.extend16_s', 16]])

const constOf = (n) => isArr(n) && n[0] === 'i32.const' && n.length === 2 && typeof n[1] === 'number' && Number.isInteger(n[1]) ? n[1] | 0 : null
const width = (m) => 32 - Math.clz32(m)

/** `n` where its low `b` bits alone are read (1 to 31): the same node, or a tree equal in them. */
const low = (n, b) => {
  const c = constOf(n)
  if (c !== null) { const s = 32 - b, v = c << s >> s; return v === c ? n : ['i32.const', v] }
  if (!isArr(n) || n.length !== 3) return n
  const op = n[0]
  if (RING.has(op)) {
    const x = low(n[1], b), y = low(n[2], b)
    return x === n[1] && y === n[2] ? n : [op, x, y]
  }
  if (op === 'i32.and') {
    const at = constOf(n[2]) !== null ? 2 : 1, m = constOf(n[at])
    if (m === null) { const x = low(n[1], b), y = low(n[2], b); return x === n[1] && y === n[2] ? n : [op, x, y] }
    const all = (1 << b) - 1, x = n[3 - at]
    if ((m & all) === all) return low(x, b)
    const y = low(x, Math.min(b, width(m)) || 1)
    return y === x ? n : at === 2 ? [op, y, n[2]] : [op, n[1], y]
  }
  if (op === 'i32.shl') {
    const k = constOf(n[2])
    if (k === null || k < 1 || k >= b) return n
    const x = low(n[1], b - k)
    return x === n[1] ? n : [op, x, n[2]]
  }
  return n
}

// `n`, its operands narrowed where it reads their low bits alone
const reader = (n) => {
  const op = n[0]
  if (op === 'i32.and' && n.length === 3) {
    const at = constOf(n[2]) !== null ? 2 : 1, m = constOf(n[at])
    if (m === null || m <= 0) return n
    const x = low(n[3 - at], width(m))
    return x === n[3 - at] ? n : at === 2 ? [op, x, n[2]] : [op, n[1], x]
  }
  if (op === 'i32.shl' && n.length === 3) {
    const k = constOf(n[2])
    if (k === null || k < 1 || k > 31) return n
    const x = low(n[1], 32 - k)
    return x === n[1] ? n : [op, x, n[2]]
  }
  const b = STORES.get(op) ?? EXTENDS.get(op)
  if (b === undefined) return n
  const at = n.length - 1, x = low(n[at], b)
  if (x === n[at]) return n
  const out = n.slice()
  out[at] = x
  return carry(n, out)
}

/** Narrow the constants every function of `ast` (a module, or one node) reads the low bits of. */
export function lowBits(ast) {
  if (!isArr(ast)) return ast
  for (let i = 1; i < ast.length; i++) if (isArr(ast[i])) ast[i] = reader(lowBits(ast[i]))
  return ast
}
