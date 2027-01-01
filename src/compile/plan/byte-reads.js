/**
 * A body that reads or writes bytes through a name no caller gives a kind runs, where the name holds a Uint8Array, as
 * a copy over a fresh name of that kind.
 *
 *     const rd32 = (e, t) => e[t] << 24 | e[t + 1] << 16 | e[t + 2] << 8 | e[t + 3]
 *
 * A codec's or a cipher's leaves take their buffers out of an object, a Map or a closure's arguments, and nothing the
 * program says of them names an array: each `e[t]` asks what `e` is, and whether `t` is an index at all. What the body
 * does with the elements says what they are: shifted into a word (`e[t] << 24`), stored masked (`e[t] = x & 255`),
 * combined bitwise with one of those (`o[i] = n[i] ^ key[i]`). So the body stands twice under one test of its names:
 *
 *     if (e instanceof Uint8Array && t === (t | 0)) { const e′ = e, t′ = t | 0; return e′[t′] << 24 | … }
 *     return e[t] << 24 | …
 *
 * and in the copy each element is a load under its bounds test, at a word (the class test proves the element kind to the
 * summary; a view, a subclass's instance too, is one; the parameters it is indexed by are asked for int32s). Any other
 * value runs the body as written: a guess that is wrong costs the test.
 *
 * The names: a body's parameters it never writes, whose kind may hold a typed array and names no one constructor, read
 * and written through a Number, asked for their length, passed on, and nothing else (a method is the class's own: a
 * Buffer's `slice` is no Uint8Array's), at `MIN_USES` places or in a loop. An export is left its own contract of its
 * parameters (narrow/param-abi.js); a body that holds a closure or suspends is not copied (plan/versions.js), its loops
 * are (plan/kind-split.js, which asks `readsBytes` where no value of a name says what it holds).
 *
 * @module compile/plan/byte-reads
 */
import { ctx } from '../../ctx.js'
import { T, TYPEOF, blockStmts, extractParams, isBlockBody, isReassigned, literalNumber, some, walkAst } from '../../ast.js'
import { K, core, hasTag, tagOf, typedAux, UNKNOWN } from '../../summary/kind.js'
import { typedCtorBase } from '../../typed-provenance.js'
import { frameNode } from '../../function.js'
import { freshId } from '../../ir.js'
import { isExported } from '../func-exports.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { nodeSize } from './common.js'
import { underNumbers } from './keyed-members.js'
import { copyLoop } from './versions.js'

const isArr = Array.isArray
const MIN_USES = 4, MAX_SIZE = 1500
const LOOPS = new Set(['for', 'while', 'do', 'for-of', 'for-in']), WORD_SHIFTS = new Set([8, 16, 24])
const bitwise = (n) => n[0] === '^' || n[0] === '|' || n[0] === '&'

/** The names of `names` whose elements `node` takes for bytes, and does nothing else with; and `counts`, those of
 *  `names` it indexes them by, which the copy reads as the words they are. */
export const readsBytes = (node, names, view) => {
  const at = new Map(), open = new Set()
  for (const n of names) {
    const k = view.kindOf(n)
    if (k != null && hasTag(k, K.TYPED) && (tagOf(core(k)) !== K.TYPED || typedAux(k) === UNKNOWN)) at.set(n, { uses: 0, other: false, bytes: false, counts: new Set() })
    if (k != null && hasTag(k, K.NUMBER)) open.add(n)
  }
  if (!at.size) return { bytes: [], counts: [] }
  // Whether an index is a Number, given that the names of `counts` are.
  const number = (n, counts) => typeof n === 'string' && open.has(n) ? !!counts.add(n)
    : isArr(n) && (n[0] === '+' || n[0] === '-') && n.length === 3 ? number(n[1], counts) && number(n[2], counts)
    : tagOf(view.kindOfExpr(n)) === K.NUMBER
  const element = (n, counts) => isArr(n) && n[0] === '[]' && n.length === 3 && typeof n[1] === 'string' && number(n[2], counts ?? new Set())
  const known = (name) => typedCtorBase(view.typedCtorOfExpr(name)) === 'new.Uint8Array'
  const byte = (n) => isArr(n) && (element(n) ? at.get(n[1])?.bytes === true || known(n[1])
    : n[0] === '&' ? literalNumber(n[1]) === 255 || literalNumber(n[2]) === 255 || byte(n[1]) || byte(n[2])
    : bitwise(n) ? byte(n[1]) && byte(n[2]) : n[0] === '>>>' && literalNumber(n[2]) === 24)
  let told = false
  const tell = (n) => { const p = element(n) ? at.get(n[1]) : null; if (p && !p.bytes) p.bytes = told = true }
  const walk = (n, weight) => {
    const op = n[0]
    if (op === 'str' || op == null) return
    if (LOOPS.has(op)) weight = MIN_USES
    if (op === '<<' && WORD_SHIFTS.has(literalNumber(n[2]))) tell(n[1])
    else if (op === '=' && byte(n[2])) tell(n[1])
    else if (bitwise(n)) { if (byte(n[1])) tell(n[2]); if (byte(n[2])) tell(n[1]) }
    const reads = element(n, at.get(n[1])?.counts) || op === '.' && n[2] === 'length'
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (isArr(c)) { walk(c, weight); continue }
      const p = typeof c === 'string' && !(op === '.' && i === 2) ? at.get(c) : null
      if (!p) continue
      if (i === 1 && reads) p.uses += op === '.' ? 0 : weight
      else if (op !== ',' && !(op === '()' && i > 1) && !(op === '[]' && i === 2) && op !== '+' && op !== '-') p.other = true
    }
  }
  // (what one name's bytes say of another's, `o[i] = n[i] ^ k[i]`, either way round)
  do { told = false; for (const p of at.values()) p.uses = 0; walk(node, 1) } while (told)
  const found = [...at].filter(([, p]) => p.bytes && !p.other && p.uses >= MIN_USES), bytes = found.map(([n]) => n)
  return { bytes, counts: [...new Set(found.flatMap(([, p]) => [...p.counts]))].filter(n => !bytes.includes(n)) }
}
const word = (n) => ['|', n, [null, 0]]
/** The test that `readsBytes`' names are what it takes them for. */
export const byteTest = ({ bytes, counts }) => [...bytes.map(n => ['instanceof', n, 'Uint8Array']), ...counts.flatMap(n => [['===', ['typeof', n], [null, TYPEOF.number]], ['===', n, word(n)]])].reduce((a, b) => ['&&', a, b])

/** `body` under a test of the parameters it reads bytes through, or null. */
const versioned = (body, params, frame, view) => {
  if (!view || !isArr(body) || !params.length || nodeSize(body) > MAX_SIZE || some(body, n => n[0] === '=>' || n[0] === 'yield' || n[0] === 'await')) return null
  const plain = underNumbers(body, params), found = readsBytes(plain, params.filter(p => !isReassigned(frame, p)), view)
  if (!found.bytes.length) return null
  const names = [...found.bytes, ...found.counts], fresh = new Map(names.map(n => [n, `${n}${T}b${freshId(ctx)}`]))
  const copy = copyLoop(underNumbers(body, found.bytes), 'b', null, fresh)
  const test = byteTest(found), held = ['const', ...found.bytes.map(n => ['=', fresh.get(n), n]), ...found.counts.map(n => ['=', fresh.get(n), word(n)])]
  return isBlockBody(body) ? ['{}', [';', ['if', test, ['{}', [';', held, ...blockStmts(copy)]], ['{}', [';', ...blockStmts(body)]]]]]
    : ['{}', [';', ['if', test, ['{}', [';', held, ['return', copy]]]], ['return', body]]]
}

/** Version the body of each closure written in `root`. Whether any was. */
const closures = (root) => {
  let rewrote = false
  walkAst(root, { enter: (n) => {
    if (n[0] !== '=>') return
    const body = versioned(n[2], extractParams(n[1]).filter(p => typeof p === 'string'), [';', n[1], n[2]], ctx.summary?.at(n[1]))
    if (body) { n[2] = body; rewrote = true }
  } })
  if (rewrote) { invalidateProgramFactsCache(root); invalidateBodies([root]) }
  return rewrote
}

/** Version each body, a function's or a closure's, that reads bytes through a parameter of no known kind; `ast`, the
 *  module's own statements, whose closures no function holds. Whether any was. */
export const versionByteReads = (ast) => {
  if (ctx.transform.optimize?.splitLoopKinds === false) return false
  let changed = false
  for (const root of [ast, ...(ctx.module.moduleInits ?? [])]) if (closures(root)) changed = true
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body || func.sig?.dispatcher) continue
    if (closures(func.body)) changed = true
    const body = isExported(func) ? null : versioned(func.body, (func.sig?.params ?? []).map(p => p.name).filter(p => p !== func.rest), frameNode(func), ctx.summary?.at(func.sig))
    if (body) { invalidateProgramFactsCache(func.body); invalidateBodies([func.body]); func.body = body; changed = true }
  }
  return changed
}
