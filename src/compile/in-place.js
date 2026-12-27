/**
 * A callback that runs in place: an arrow written as the callback of a walk the
 * emitter builds (module/array.js, module/typedarray.js,
 * module/array/early-exit.js). The walk calls it there, so its statements are
 * emitted in the walk (module/array/callback.js makeCallback): no closure, no
 * call_indirect, no argument array.
 *
 * It is the emitter's choice alone. To every analysis the arrow is the closure
 * it is written as: a local of the enclosing function it writes is held in a
 * cell (compile/analyze-scans.js boxedCaptures), which the inlined statements
 * read and write as the function's own code does. A cell no closure took is
 * a local again in the optimizer (optimize/cells.js).
 *
 * The arrow's value is plain: no `return`, or one as its last statement. It
 * writes none of its parameters (they are the walk's locals), and nothing it
 * declares outlives its round: a function it makes is the callback of a walk of
 * its own that runs in place (`xs.forEach(x => ys.forEach(y => { s += x * y }))`),
 * a loop in a loop. A program with a BigInt plans each node's carrier, which the
 * walk's rebuilt nodes would lose: there no value the body reads may be one.
 *
 * @module compile/in-place
 */
import { ctx } from '../ctx.js'
import { blockStmts, callArgs, collectAssignedNames, collectParamNames, extractParams, isBlockBody, some } from '../ast.js'
import { TYPED_ELEM_NAMES } from '../../layout.js'
import { VAL } from '../reps.js'
import { K, NUMBER, hasTag, typedElemKind } from '../summary/kind.js'
import { representationProgramHasBigint } from './representation-plan.js'

// (what an arrow's body may not hold to run in place: a receiver of its own, a function no walk calls)
const OWN = new Set(['function', 'class', 'this', 'yield', 'await'])

// The methods whose walk the emitter builds, and the arguments each hands its callback.
const WALKS = new Map([...['map', 'filter', 'forEach', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap'].map(m => [m, 3]),
  ['reduce', 4], ['reduceRight', 4], ['sort', 2], ['toSorted', 2]])
const FROM = new Set(['Array', ...TYPED_ELEM_NAMES].map(name => name + '.from'))

const spreads = (a) => Array.isArray(a) && a[0] === '...'

/** Where the call `n` holds the callback of a walk the emitter builds, and the arguments the walk hands it
 *  (`{ at, takes }`), else null. `view`: the summary's of the function `n` stands in, which holds the receiver to an
 *  array, a typed array of Numbers, a Map or a Set, and none of the kind to a member of its own by the method's name. */
export const walkOf = (n, view) => {
  if (n[0] !== '()') return null
  const callee = n[1]
  if (typeof callee === 'string') return FROM.has(callee) ? { at: 1, takes: 2 } : null
  if (!Array.isArray(callee) || callee[0] !== '.' || !WALKS.has(callee[2]) || !view) return null
  const [, recv, method] = callee, val = view.valOfExpr(recv)
  if (val === VAL.MAP || val === VAL.SET) return method === 'forEach' && !ctx.summary.memberMayBeOwnOn(method, val) && !callArgs(n).some(spreads) ? { at: 0, takes: 3 } : null
  if (val !== VAL.ARRAY && (val !== VAL.TYPED || method === 'flatMap' || typedElemKind(view.kindOfExpr(recv)) !== NUMBER) || ctx.summary.memberMayBeOwnOn(method, val)) return null
  return callArgs(n).some(spreads) ? null : { at: 0, takes: WALKS.get(method) }
}

/** The statements an arrow body runs before its value, and the value: its last
 *  statement's `return`, else undefined (null). An expression body is its value. */
export const bodyParts = (body) => {
  const stmts = isBlockBody(body) ? blockStmts(body) : null
  if (!stmts) return { stmts: [], value: body }
  const last = stmts[stmts.length - 1]
  return Array.isArray(last) && last[0] === 'return' ? { stmts: stmts.slice(0, -1), value: last[1] ?? null } : { stmts, value: null }
}

/** The names an arrow's body declares: its `let`/`const` targets, a value's
 *  among them (a spliced call's `(const t = a, …)`), and `catch` parameters.
 *  A nested arrow's are its own. */
export const declaredNames = (body) => {
  const out = new Set()
  some(body, n => {
    if (n[0] === 'let' || n[0] === 'const') collectParamNames(n.slice(1).map(d => Array.isArray(d) && d[0] === '=' ? d[1] : d), out)
    else if (n[0] === 'catch' && n.length === 4 && typeof n[2] === 'string') out.add(n[2])
    return false
  })
  return out
}

// The operand slots that name nothing a body reads: a member's name, a literal's key, a label, a caught name's binding.
const NAMED = { '.': 2, '?.': 2, ':': 1, 'break': 1, 'continue': 1, 'label': 1, 'catch': 2 }
const READS = new Set(['.', '?.', '[]', '?.[]', '()', '?.()'])

/** Whether nothing `node` reads can be a BigInt: no name, member, element or call result of a kind with one, and no
 *  literal. (An operator makes one of nothing else.) `view`: the summary's of the arrow `node` is in. */
export const readsNoBigint = (node, view) => {
  if (typeof node === 'string') return !hasTag(view.kindOfExpr(node), K.BIGINT)
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str') return true
  const [op] = node
  if (op === 'bigint' || READS.has(op) && hasTag(view.kindOfExpr(node), K.BIGINT)) return false
  if (op === '=>') return readsNoBigint(node[2], ctx.summary.at(node[1] ?? node[2]))
  for (let i = op === '()' && typeof node[1] === 'string' ? 2 : 1; i < node.length; i++)
    if (i !== NAMED[op] && !readsNoBigint(node[i], view)) return false
  return true
}

/** Whether a walk runs the callback `fn` in place. `nested` takes the arrows
 *  of the walks its body holds, each run in place with it: the emitter keeps
 *  them (ctx.plans.inPlace), as it emits their calls from rebuilt nodes. */
export const runsInPlace = (fn, nested = null) => {
  if (!Array.isArray(fn) || fn[0] !== '=>') return false
  if (ctx.plans.inPlace.has(fn)) return true
  const params = extractParams(fn[1])
  if (!params.every(p => typeof p === 'string')) return false
  const view = ctx.summary?.at(fn[1] ?? fn[2]) ?? null, given = new Set()
  let returns = 0
  if (some(fn[2], n => {
    if (n[0] === 'return') returns++
    if (n[0] === '=>') { nested?.push(n); return !given.has(n) && !ctx.plans.inPlace.has(n) || !runsInPlace(n, nested) }
    const walk = walkOf(n, view)
    if (walk) given.add(callArgs(n)[walk.at])
    return OWN.has(n[0])
  })) return false
  const stmts = isBlockBody(fn[2]) ? blockStmts(fn[2]) : null
  if (returns > (stmts && stmts[stmts.length - 1]?.[0] === 'return' ? 1 : 0)) return false
  const written = collectAssignedNames(fn[2], new Set())
  return !params.some(p => written.has(p)) && (!representationProgramHasBigint(ctx) || view != null && readsNoBigint(fn[2], view))
}
