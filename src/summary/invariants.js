/** What a settled summary holds to, armed (`if (DBG_INVARIANTS) …` at each call, src/debug.js): one more round of the solve moves
 *  no fact, and the readers it publishes claim nothing its walks did not find. A release build holds none of this. */
import { nodeKey } from '../ast.js'
import { K, UNKNOWN, bitOf, core, hasTag, join, paramOf, tagOf, tagsOf } from './kind.js'

// The facts of a solve as they stand: each table by its entries, a list or a record in one (a range, a shape) by its
// values, a node as itself.
const factsNow = (v, depth = 0) => v instanceof Set ? new Map(Array.from(v, x => [x, true]))
  : v instanceof Map ? new Map(Array.from(v, ([k, x]) => [k, factsNow(x, depth + 1)]))
  : depth < 6 && (Array.isArray(v) ? depth < 2 || typeof v[0] !== 'string' : v !== null && typeof v === 'object') ? new Map(Object.entries(v).map(([k, x]) => [k, factsNow(x, depth + 1)]))
  : v
// The first fact that differs between two of those, by its path, or null.
function movedFact(was, now, at = '') {
  if (!(was instanceof Map && now instanceof Map)) return Object.is(was, now) ? null : `${at}: ${was} to ${now}`
  for (const [k, x] of was) { const moved = now.has(k) ? movedFact(x, now.get(k), `${at}/${k}`) : `${at}/${k}, gone`; if (moved) return moved }
  for (const k of now.keys()) if (!was.has(k)) return `${at}/${k}, new`
  return null
}

/** A settled solve (summary/index.js): one more `round` of it moves none of its `facts`. */
export function assertSettled(facts, round) {
  const was = factsNow(facts)
  noted = new Map()
  const again = round(), moved = movedFact(was, factsNow(facts))
  ended = noted; noted = null
  if (again || moved) throw new Error(`summary: one more round of a settled solve moves ${moved ?? 'a fact of its own'}`)
}

const entryNames = list => list.map(([fn, param]) => `${fn}(${param})`)

/** The exported parameters solves of the program find Numbers with no earlier summary's list to start from: `first`, by one from
 *  none, and `all`, by one more from what the last found while they do not name each of `held` and find more (a parameter
 *  stored at an index another gives is asked for as a Number once that other is one). Null where a solve asks for a restart. */
export function entriesFound(held, solve) {
  const from = solve([])
  if (!from) return null
  const first = entryNames(from), want = entryNames(held)
  let all = first
  for (let list = from; want.some(e => !all.includes(e));) {
    const next = solve(list)
    if (!next || next.length <= list.length) break
    list = next; all = entryNames(next)
  }
  return { first, all }
}

/** A solve started from an earlier summary's list `held` keeps what one from none finds, and of the list what such solves find. */
export function assertEntries({ first, all }, held, kept) {
  if (!kept) return
  const now = entryNames(kept), lost = first.filter(e => !now.includes(e)), stale = entryNames(held).filter(e => now.includes(e) && !all.includes(e))
  if (lost.length || stale.length) throw new Error(`summary: from an earlier summary's list the entries held Numbers lose [${lost}] and keep [${stale}], against a solve from none`)
}

// What each walk of that further round found an expression to be: node → [scope, kind, …].
let noted = null, ended = null
export const noteKind = (n, scope, k) => {
  if (noted === null || !Array.isArray(n)) return
  const at = noted.get(n)
  if (at === undefined) noted.set(n, [scope, k]); else at.push(scope, k)
}

const kindText = k => Object.keys(K).filter(name => name !== 'NONE' && name !== 'ANY' && (k & 1 << 15 + K[name]) !== 0).join('|') + (paramOf(k) === UNKNOWN ? '' : `:${paramOf(k)}`)

/** The readers a solve publishes (query.js) answer for an expression what its walks found it to be, or something wider: a claim
 *  narrower than a walk's is one no walk made. NONE is no claim: code no call reaches, or a value query.js has no word for. */
export function assertAnswers(published, { cellUp, cellShapes, cellLostObject, shapeCells, closureSets, layouts }, base) {
  const members = id => id >= base ? closureSets[id - base] : [id]
  const covers = (claim, k) => {
    const t = tagOf(core(claim)), p = paramOf(claim), at = paramOf(k)
    // (objects beside primitives are kept in a dictionary's cell, which may hold no dictionary: index.js shapeCells)
    const tags = tagOf(core(k)) === K.ANY && hasTag(k, K.HASH) && at !== UNKNOWN && shapeCells.has(cellUp[at]) ? tagsOf(k) & ~bitOf(K.HASH) : tagsOf(k)
    if ((tags & ~claim) !== 0) return false
    if (p === UNKNOWN || tagOf(core(k)) === K.NONE) return true
    if (t === K.TYPED) return join(core(claim), core(k)) === core(claim)
    if (t === K.OBJECT) return at !== UNKNOWN && members(at).every(site => layouts[site] === p)
    if (t === K.CLOSURE) return at !== UNKNOWN && members(at).every(id => members(p).includes(id))
    // a cell: an array's, a collection's or a dictionary's, which beside other kinds stands for the objects joined there too
    const c = cellUp[p]
    if (tagOf(core(k)) === K.OBJECT && at !== UNKNOWN) return members(at).every(site => cellShapes.get(c)?.has(site) || cellShapes.get(c)?.has(layouts[site]))
    return ![K.ARRAY, K.MAP, K.SET, K.HASH, K.OBJECT].some(tag => hasTag(k, tag)) || (at === UNKNOWN ? cellLostObject.has(c) : cellUp[at] === c)
  }
  for (const [n, walks] of ended) for (let i = 0; i < walks.length; i += 2) {
    const claim = published.at(walks[i]).kindOfExpr(n)
    if (claim !== K.NONE && !covers(claim, walks[i + 1])) throw new Error(`summary: ${kindText(claim)} is read of ${nodeKey(n).slice(0, 160)}, where a walk found ${kindText(walks[i + 1])}`)
  }
  ended = null
}
