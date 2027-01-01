/**
 * One unit of a string, however it is spelled.
 *
 * `s.charAt(i)`, `s.substring(i, i + 1)`, `s.slice(i, i + 1)` and `s.substr(i, 1)`
 * read the one unit at `i`. They part where no unit stands there: a place below
 * zero is none to the first two, counts from the end to the others, and a range
 * whose ends are no whole numbers may hold two units or none (`i + 1` rounds, and
 * each end is truncated alone: ECMA-262 22.1.3.25, 22.1.3.22, B.2.2.1).
 *
 * @module string-units
 */
import { nodeEqual } from './ast.js'

const isArr = Array.isArray
const int = (e) => isArr(e) && e[0] == null && e.length === 2 && Number.isInteger(e[1]) ? e[1] : null

/** An index as a term and a whole number beside it: `i - 1` is `[i, -1]`. */
const term = (e) => {
  if (int(e) != null) return [null, int(e)]
  if (isArr(e) && e.length === 3 && (e[0] === '+' || e[0] === '-')) {
    const k = int(e[2])
    if (k != null) return [e[1], e[0] === '+' ? k : -k]
    if (e[0] === '+' && int(e[1]) != null) return [e[2], int(e[1])]
  }
  return [e, 0]
}

/**
 * The place of the one unit `s.<method>(...args)` reads: `{ at, whole, below }`, null where it is no such read.
 * `at`: the index. `whole`: one unit where the index is a whole number, and written twice. `below`: what an
 * index below zero reads, `'none'`, the unit counted from the `'end'`, or that one and no less than the `'first'`.
 */
export const unitRange = (method, args) => {
  const [a, b] = args
  if (method === 'charAt') return { at: a ?? [null, 0], whole: false, below: 'none' }
  if (a == null || b == null) return null
  if (method === 'substr') return int(b) === 1 ? { at: a, whole: false, below: 'first' } : null
  if (method !== 'substring' && method !== 'slice') return null
  const [x, j] = term(a), [y, k] = term(b)
  return k === j + 1 && nodeEqual(x, y) ? { at: a, whole: true, below: method === 'slice' ? 'end' : 'none' } : null
}
