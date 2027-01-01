/**
 * A `do B while (c)` whose test holds already where the loop is entered is `while (c) B`.
 *
 * Every pass that reads a loop reads what its test says of a round's start: the counter below its bound, two cursors
 * that have not met (`while (i < j)`, a reversal), a number not yet zero. A do-while's first round runs under no test,
 * so the form it is lowered to (src/normalize.js: `let F = true; while (F || c) { F = false; B }`) says nothing of any
 * round: its counters are words by no proof, each is tested every round, and so is every length it is held below.
 *
 * The source gives no reason to expect the test to fail before the first round, and mostly knows it does not (a run to
 * reverse of two elements or more, a number with one digit at least): a copy under the test, `if (c) { while (c) B }
 * else { the loop as written }`. The test is asked once more than the program asks it, before the first round, so it
 * is one that has no effect and cannot throw, over Numbers and booleans (exit-tests.js speculative); asked twice with
 * nothing between, it answers the same. The walk, the loops it admits and the copies are plan/versions.js's, a copy of
 * at most MAX_SIZE nodes.
 *
 * Where the numbers the test reads at the entry decide it (`if (k >= 3) { i = 1; j = k - 1; do … while (i < j) }`: 1 is
 * below 2 and up), the copy stands alone: the loop as written would only give its names the numbers of rounds that never
 * run. type/interval-proof.js holds them: the operands are written, for the walk alone, to names of their own ahead of the
 * test.
 *
 * @module compile/plan/entered-loops
 */
import { ctx } from '../../ctx.js'
import { T, copyLoc, walkAst } from '../../ast.js'
import { cloneWithSubst } from '../../type.js'
import { K, core, tagOf, isNullable, hasTag } from '../../summary/kind.js'
import { NUMBER as ANY_NUMBER } from '../../summary/num-range.js'
import { scanIntervalIdx } from '../../type/interval-proof.js'
import { enterActiveFunction, restoreActiveFunction } from '../active-function.js'
import { callersEntry } from './integral-loops.js'
import { speculative } from './exit-tests.js'
import { copyLoop, versionLoops } from './versions.js'

const MAX_SIZE = 400
const isArr = Array.isArray
const truthy = (k) => k != null && !isNullable(k) && !hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT) && (tagOf(core(k)) === K.NUMBER || tagOf(core(k)) === K.BOOL)

/** The parts of a lowered do-while: its flag, its test and its body; null for another loop. */
const doWhile = (loop) => {
  const [op, test, block] = loop
  if (op !== 'while' || !isArr(test) || test[0] !== '||' || typeof test[1] !== 'string' || !test[1].startsWith(`${T}do`)) return null
  const list = isArr(block) && block[0] === '{}' ? block[1] : null, first = isArr(list) && list[0] === ';' ? list[1] : null
  return isArr(first) && first[0] === '=' && first[1] === test[1] ? { test: test[2], body: list.slice(2).flatMap(s => isArr(s) && s[0] === ';' ? s.slice(1) : [s]) } : null
}

// Whether two numbers (summary/num-range.js) stand in an order wherever they are met.
const ORDERED = {
  '<': (a, b) => a.hi < b.lo, '<=': (a, b) => a.hi <= b.lo, '>': (a, b) => a.lo > b.hi, '>=': (a, b) => a.lo >= b.hi,
  '!==': (a, b) => a.hi < b.lo || a.lo > b.hi, '!=': (a, b) => a.hi < b.lo || a.lo > b.hi,
}
const ENTRY = `${T}entry`, ZERO = [null, 0]
/** The test's operands at the entry, a name each, for the walk to value: `a < b`, and a number read for its truth against 0. */
const asked = (test, n) => {
  const sides = isArr(test) && test.length === 3 && test[0] in ORDERED ? [test[1], test[2]] : [test, ZERO]
  return ['let', ...sides.map((e, i) => ['=', `${ENTRY}${n}${i}`, cloneWithSubst(e, new Map())])]
}
const isAsked = (s) => isArr(s) && s[0] === 'let' && s.length === 3 && isArr(s[1]) && typeof s[1][1] === 'string' && s[1][1].startsWith(ENTRY)

let serial = 0
const entered = (loop, at) => {
  const d = doWhile(loop)
  if (!d) return null
  const view = ctx.summary.at(at.scope ?? at.func.sig)
  if (!speculative(d.test, view) || !truthy(view.kindOfExpr(d.test))) return null
  const copy = copyLoop(copyLoc(loop, ['while', d.test, ['{}', [';', ...d.body]]]), 'do', at.inner)
  // (the walk that values the operands is of a function's own list: settle)
  return { before: at.scope ? null : [asked(d.test, serial++)], arms: [[cloneWithSubst(d.test, new Map()), [copy]]] }
}

/** The copies whose test the numbers at the entry decide stand alone, in the place of the flag and the loop; the questions go. */
const settle = (func) => {
  const sites = []
  walkAst(func.body, { enter: (n, parent, idx) => {
    if (n[0] === '=>') return false
    if (n[0] === ';' && n.length === 3 && isArr(n[2]) && n[2][0] === '{}' && isArr(n[2][1]) && isAsked(n[2][1][1])) sites.push([n, parent, idx])
  } })
  if (!sites.length) return
  // (a name that holds a Number, or undefined, which a comparison and arithmetic read as NaN: what a test
  // before the loop says of it is then a fact)
  const view = ctx.summary.at(func.sig), assume = (x) => { const k = view.kindOf(x); return k != null && tagOf(core(k)) === K.NUMBER && !hasTag(k, K.NULLISH) ? ANY_NUMBER : null }
  const written = new Map(), prev = enterActiveFunction(ctx, { sig: func.sig, body: func.body })
  try { scanIntervalIdx(func.body, () => null, { entry: callersEntry(func), written, assume }) } finally { restoreActiveFunction(ctx, prev) }
  for (const [low, parent, idx] of sites) {
    const list = low[2][1], [, ask, held] = list, test = held[1], a = written.get(ask[1]), b = written.get(ask[2])
    const holds = ORDERED[isArr(test) && test.length === 3 && test[0] in ORDERED ? test[0] : '!==']
    if (a && b && !a.nan && !b.nan && holds(a, b)) parent[idx] = held[2][1][1]
    else list.splice(1, 1)
  }
}

/** Whether any do-while took a copy under its test. */
export const enterLoops = () => {
  serial = 0
  if (!versionLoops(entered, MAX_SIZE)) return false
  for (const func of ctx.funcs.list) if (!func.raw && func.body) settle(func)
  return true
}
