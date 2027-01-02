/**
 * Word elements: an array of Numbers whose elements the program indexes by keeps each whole one as a word.
 *
 * A plain array's cell is a double: `k = perm[0]`, and `perm[k]` makes a word of it, a Number of the word, and compares
 * the two before it has an address, eight to ten cycles each load of a permutation, a list's links, a table of offsets.
 * A cell of such an array holds, in the same eight bytes,
 *   - a whole number of a signed 32-bit word, never -0: the word, sign-extended to 64 bits;
 *   - any other Number, and undefined, null and a hole: the bits it has in any array.
 * One comparison of the cell with its own low word tells the two, with no conversion, so every Number is kept and no
 * range is asked of the summary: a fraction, a NaN or 2^40 stored among the indices is one more cell.
 *
 * What the two forms share are the bits 1 to 2^31 - 1 and, sign-extended, 0xFFFFFFFF_80000000 and up. The first are the
 * bits of the least subnormals (4.94e-324 to 1.06e-314, IEEE 754 binary64), kept with 0xFFFE above them, which no value
 * has; the others are NaNs no store makes: what a store writes is normalized (ir/sentinels.js canonicalNumberIR), and
 * a box's bits begin 0x7FF8 (layout.js). +0 has the bits of the word 0, which it is.
 *
 * Which arrays: the summary's cells (its allocation classes of arrays) that hold Numbers, a hole, undefined or null
 * aside, made by a literal, `new Array()` or `new Array(n)`, read and stored by the emitter's own element paths alone
 * (compile/numeric-arrays.js takes that census, and tags their pointers: a walk of memory reads no element of one for a
 * pointer), every index read and store under a receiver that is an array of the cell and nothing else; and whose
 * elements reach the index of an array, a typed array or a string: read there, or through names, arithmetic, the program's
 * calls and the elements of another such array; not through a running sum. An array whose elements the summary bounds past
 * the signed word (flags in the 32nd bit) keeps doubles.
 *
 * @module compile/word-elements
 */
import { ctx } from '../ctx.js'
import { siteArgs } from '../ast.js'
import { frameRoots } from '../function.js'
import { K, tagOf, core } from '../summary/kind.js'

const isArr = Array.isArray
// The operators an index's value goes through from the names and elements it is made of.
const SUMS = new Set(['+', '-', '*', '%', '|', '&', '^', '<<', '>>', '>>>', '~', 'u-', 'u+', '++', '--', 'postfix', '&&', '||', '??'])
const INDEXED = new Set([K.ARRAY, K.TYPED, K.STRING])
const UPDATES = new Set(['+=', '-=', '*=', '%=', '|=', '&=', '^=', '<<=', '>>=', '>>>='])

// A running sum, `s += e` or `s = s + e`: a double whatever its terms were read as (nothing bounds it), and the read of
// one in a loop over a row is a lane's (compile/analyze-scans.js collectCellSums).
const sums = (n) => n[0] === '+=' || n[0] === '-=' || n[0] === '=' && isArr(n[2]) && (n[2][0] === '+' || n[2][0] === '-') && n[2].length === 3 && (n[2][1] === n[1] || n[2][2] === n[1])

/** The cells of `candidates` whose elements reach an index. `views(key)`: the summary's answers in a scope. */
export const wordCellsOf = (candidates, moduleRoots, funcs, views) => {
  // What each name's binding (a number) and each cell ('e' and it) is written from, and what an index is.
  const from = new Map(), work = [], reached = new Set(), named = new Map(funcs.map((f) => [f.name, f]))
  const reach = (x) => { if (!reached.has(x)) { reached.add(x); work.push(x) } }
  const keys = (view, name) => { const k = view.keyOfName(name); return k === null ? [] : typeof k === 'number' ? [k] : k }
  const cellOf = (view, e) => { const c = view.arrayCellOf(e); return c === null ? null : 'e' + c }
  const terms = (view, e, out) => {
    if (typeof e === 'string') { for (const k of keys(view, e)) out(k); return }
    if (!isArr(e) || e[0] == null) return
    const op = e[0]
    if (op === '[]' && e.length === 3) { const c = cellOf(view, e[1]); if (c !== null) out(c) }
    else if (op === '()' && e.length === 2 || op === '=') terms(view, e[e.length - 1], out)
    else if (op === ',' || op === '(') terms(view, e[e.length - 1], out)
    else if (op === '?:') { terms(view, e[2], out); terms(view, e[3], out) }
    else if (SUMS.has(op)) for (let i = 1; i < e.length; i++) terms(view, e[i], out)
  }
  const write = (to, view, e) => { if (to === null) return; let set = from.get(to); if (!set) from.set(to, set = new Set()); terms(view, e, (x) => set.add(x)) }
  const visit = (n, view) => {
    if (!isArr(n) || n[0] == null) return
    const op = n[0]
    if (op === '=>') { visit(n[2], views(n[2])); return }
    if (op === '[]' && n.length === 3 && INDEXED.has(tagOf(core(view.kindOfExpr(n[1]))))) terms(view, n[2], reach)
    else if (op === '=' || UPDATES.has(op)) {
      if (typeof n[1] === 'string') { if (!sums(n)) for (const k of keys(view, n[1])) write(k, view, n[2]) }
      else if (isArr(n[1]) && n[1][0] === '[]' && n[1].length === 3) write(cellOf(view, n[1][1]), view, n[2])
    } else if (op === '()' && n.length > 2) {
      const callee = n[1], args = siteArgs(n)
      if (isArr(callee) && callee[0] === '.' && (callee[2] === 'push' || callee[2] === 'fill')) for (const a of callee[2] === 'push' ? args : args.slice(0, 1)) write(cellOf(view, callee[1]), view, a)
      const f = named.get(view.calleeOf(n))
      if (f?.sig) { const inner = views(f.body); f.sig.params.forEach((p, i) => { if (args[i] != null) for (const k of keys(inner, p.name)) write(k, view, args[i]) }) }
    } else if (op === '[') { const c = cellOf(view, n); if (c !== null) for (let i = 1; i < n.length; i++) write(c, view, n[i]) }
    for (let i = 1; i < n.length; i++) visit(n[i], view)
  }
  for (const root of moduleRoots) visit(root, views(''))
  for (const f of funcs) for (const root of frameRoots(f)) visit(root, views(f.body))
  while (work.length) for (const x of from.get(work.pop()) ?? []) reach(x)
  return new Set([...candidates].filter((c) => reached.has('e' + c)))
}

/** Whether the array expression `e` keeps its whole Numbers as words. */
export const wordArrayExpr = (e) => {
  const cells = ctx.runtime.wordCells
  if (!cells || e == null) return false
  const c = ctx.summary?.at(ctx.func.current)?.arrayCellOf(e)
  return c != null && cells.has(c)
}
