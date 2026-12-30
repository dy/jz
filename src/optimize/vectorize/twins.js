/**
 * Two locals a loop writes as one.
 *
 * A local that may hold a missing value carries its Number beside it (compile/num-shadow.js), written with it at each
 * definition. In a copy of the loop whose reads all hit the value is a Number, and each write of the shadow is a read
 * of the local set just ahead of it: `if (a[i] > m) m = a[i]`, `s += a[i]` from `let s = a[0]`. Two locals carried
 * from pass to pass are no fold a lane holds. One is.
 *
 * Where every write of a local `b` a pass makes is `b = a` straight after a write of `a`, and every write of `a` is
 * followed by one, the two are one value at each read of the pass if they are as the loop is entered. The loop is
 * read with `a` for `b` (`joined`), and past the strips `b` is `a`. (A pair the function writes so everywhere is one
 * register in the end, optimize/alias-locals.js: here the loop's own writes are enough, and its entry is tested.)
 *
 * @module optimize/vectorize/twins
 */
import { walkAst } from '../../ast.js'
import { isLocalGet } from './addr-model.js'
import { LOAD_OPS, STORE_OPS } from './lane-tables.js'
import { isArr } from './node-utils.js'
import { hulled } from './values.js'

const LISTS = new Set(['block', 'loop', 'then', 'else'])
const sets = (s) => isArr(s) && s[0] === 'local.set' && s.length === 3

/** The pairs of the statements `body`: `b` → `a`. */
function pairsOf(body) {
  const of = new Map(), first = new Map(), writes = new Map()
  const run = (list, from) => {
    for (let i = from + 1; i < list.length; i++) {
      const s = list[i], ahead = list[i - 1]
      if (!sets(s) || !sets(ahead) || s[1] === ahead[1] || !isLocalGet(s[2], ahead[1])) continue
      of.set(s[1], of.has(s[1]) && of.get(s[1]) !== ahead[1] ? null : ahead[1])
      first.set(s[1], (first.get(s[1]) ?? 0) + 1)
    }
  }
  run(body, 0)
  for (const s of body) walkAst(s, { enter: n => {
    if (n[0] === 'local.set' || n[0] === 'local.tee') writes.set(n[1], (writes.get(n[1]) ?? 0) + 1)
    if (LISTS.has(n[0])) run(n, 1)
  } })
  for (const [b, a] of [...of]) if (!a || of.has(a) || first.get(b) !== writes.get(b) || first.get(b) !== writes.get(a)) of.delete(b)
  return of
}

/**
 * The loop `bl` (scaffold.js) with each such pair one local, or null where it holds none it carries:
 * `{ bl, pairs, from }`, `pairs` `[b, a]`, `from` a load or store written again → the loop's own.
 */
export function joined(bl) {
  const pairs = pairsOf(bl.body)
  for (const [b, a] of [...pairs]) if (b === bl.incVar || a === bl.incVar || bl.ivs?.some(k => k.name === a || k.name === b)) pairs.delete(b)
  if (!pairs.size) return null
  const from = new Map()
  const one = (n) => {
    if (!isArr(n)) return n
    if (n[0] === 'local.get' && pairs.has(n[1])) return ['local.get', pairs.get(n[1])]
    const out = []
    for (const c of n) if (!(sets(c) && pairs.has(c[1]))) out.push(one(c))
    if (out.length === n.length && out.every((c, i) => c === n[i])) return n
    if (n.cold) out.cold = n.cold
    if (LOAD_OPS[n[0]] || STORE_OPS[n[0]]) from.set(out, n)
    return hulled(n, out)
  }
  const outside = bl.outsideReads, writes = new Set(bl.writes), read = new Map()
  for (const [b, a] of pairs) { writes.delete(b); (read.get(a) ?? read.set(a, []).get(a)).push(b) }
  return {
    pairs: [...pairs], from,
    bl: { ...bl, body: one(['block', ...bl.body]).slice(1), writes, outsideReads: { has: (name) => outside.has(name) || !!read.get(name)?.some(b => outside.has(b)) } },
  }
}
