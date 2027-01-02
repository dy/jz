/**
 * The numbers an expression's value can be, read off its tree by the one table
 * (num-range.js): literals, grouping, the operators over Numbers, a choice's arms
 * and `Math`'s functions. What a tree alone does not say, a name, an element, a
 * length, a call, its `leaf` answers: a value of the table, or null for any. A
 * choice it may answer too, where it knows what each arm's test leaves of it.
 *
 * @module summary/expr-nums
 */
import { nrBinary, nrJoin, nrMath, nrPoint, nrSquare, nrUnary } from './num-range.js'

const ONE = nrPoint(1)
// (every one over Numbers makes a Number; the five first, over two BigInts, a BigInt: 13.15.3)
const BITS = new Set(['&', '|', '^', '<<', '>>'])
const BINARY = new Set([...BITS, '>>>', '+', '-', '*', '/', '%', '**'])

export function exprNums(e, leaf, powOf) {
  if (typeof e === 'number') return nrPoint(e)
  if (!Array.isArray(e)) return leaf(e)
  const op = e[0], n = e.length
  if (op == null) return nrPoint(e[1])
  if (op === ',') return exprNums(e[n - 1], leaf, powOf)
  if (n === 3) {
    if (BINARY.has(op)) return binaryNums(op, e[1], e[2], leaf, powOf)
    // (an assignment's value is its right side's)
    if (op === '=' && typeof e[1] === 'string') return exprNums(e[2], leaf, powOf)
    if (op === '&&' || op === '||' || op === '??') return nrJoin(exprNums(e[1], leaf, powOf), exprNums(e[2], leaf, powOf))
    if (op === '()' && typeof e[1] === 'string' && e[1].startsWith('math.')) return mathNums(e[1].slice(5), e[2], leaf, powOf)
    return leaf(e)
  }
  if (n === 4 && op === '?:') return leaf(e) ?? nrJoin(exprNums(e[2], leaf, powOf), exprNums(e[3], leaf, powOf))
  if (n !== 2) return leaf(e)
  if (op === '(' || op === '()') return exprNums(e[1], leaf, powOf)
  if (op === 'u-' || op === '-') return nrUnary('u-', exprNums(e[1], leaf, powOf))
  if (op === 'u+' || op === '+') return exprNums(e[1], leaf, powOf)
  // (of a value that may be a BigInt, none)
  if (op === '~') { const a = exprNums(e[1], leaf, powOf); return a && nrUnary('~', a) }
  // (`+1` and `-1`: the member step prepare writes, `o.k = +1 o.k`)
  if (op === '++' || op === '+1') return nrBinary('+', exprNums(e[1], leaf, powOf), ONE)
  if (op === '--' || op === '-1') return nrBinary('-', exprNums(e[1], leaf, powOf), ONE)
  // (a postfix step's value is the one before it)
  if (op === 'postfix' && Array.isArray(e[1])) return exprNums(e[1][1], leaf, powOf)
  return leaf(e)
}

/** The numbers of `x op y`. */
export function binaryNums(op, x, y, leaf, powOf) {
  const a = exprNums(x, leaf, powOf)
  // (a binding by itself is its square, which no sign of its value reaches)
  if (op === '*' && x === y && typeof x === 'string') return a && nrSquare(a)
  const b = exprNums(y, leaf, powOf)
  // (one operand known a Number makes the other one: a mix with a BigInt throws)
  return a || b || !BITS.has(op) ? nrBinary(op, a, b, powOf) : null
}

const mathNums = (name, args, leaf, powOf) => {
  const list = args == null ? [] : Array.isArray(args) && args[0] === ',' ? args.slice(1) : [args]
  return list.some(a => Array.isArray(a) && a[0] === '...') ? null : nrMath(name, list.map(a => exprNums(a, leaf, powOf)), powOf)
}
