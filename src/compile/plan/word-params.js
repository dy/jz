/**
 * A function that calls itself and indexes by a Number nothing bounds has a copy for words.
 *
 * `moveDisks(n, from, to)` hands itself `3 - from - to`: a whole number by every value it ever has, and of no bound the
 * program states (a sum of two unbounded ones may be any). So the parameter is a double, and each `piles[from]` makes a
 * word of it, a Number of the word, compares the two and reads: four times a move, a third of the program's time. The
 * copy's parameter is the word, as a counter's is. A call asks once, of the value it hands over:
 *
 *   (t = E, w = t << 2 >> 2, w === t && (t !== 0 || 1 / t > 0)) ? copy(…, w) : f(…, t)
 *
 * The equality tells a whole number of 30 bits from any other, and from no number at all; the second test tells -0.
 * Thirty bits, for no array holds more elements (eight bytes each of a memory of 2^32), and a sum of a few such words
 * is still one of 32: `3 - from - to` in the copy is integer arithmetic, and its test two compares. What the copy's own
 * parameters hold is not asked again, nor a literal. The same values are handed on in the same order, and either body
 * does the same with them.
 *
 * The parameters: those of a Number whose value reaches the index of an array, through sums, names bound once and the
 * function's calls of itself, which the body does not write and no closure of it holds; not those every call is seen to
 * hand a word already. The function: one that calls itself with another index than its own, and holds no loop. What
 * calls itself seldom, or with the index it was handed, asks its indexes once a run; one without a call of itself is
 * the inliner's; and a loop has copies of its own (plan/integral-loops.js), whose tests run once a loop.
 *
 * The function as written keeps every value that is no such word, its calls of itself among them.
 *
 * @module compile/plan/word-params
 */
import { ctx } from '../../ctx.js'
import { T, callNode, cloneNode, isBlockBody, isReassigned, isSpread, sequence, siteArgs, some, walkAst } from '../../ast.js'
import { frameNode, frameRoots } from '../../function.js'
import { freshId } from '../../ir.js'
import { VAL } from '../../reps.js'
import { K, core, tagOf } from '../../summary/kind.js'
import { nrBinary, nrInts, nrPoint, nrUnary, nrWord } from '../../summary/num-range.js'
import { invalidateBodies } from '../analyze.js'
import { isDispatcher } from '../emit/class-dispatch.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { materializeVariant } from '../variant.js'
import { LOOP_OPS, nodeSize } from './common.js'

const MOST = 1000            // (nodes: what a copy repeats)
const HALF = 2 ** 29         // (a word of 30 bits: from -HALF to HALF - 1)
const SUMS = new Set(['+', '-']), BITS = new Set(['|', '&', '^', '<<', '>>', '>>>']), SIGNS = new Set(['u-', 'u+'])
const SHORT = nrInts(-HALF, HALF - 1), WORD = nrInts(-(2 ** 31), 2 ** 31 - 1)
const lit = (v) => [null, v]
const bare = (n) => Array.isArray(n) && n[0] === '()' && n.length === 2 ? bare(n[1]) : n

/** The names a sum of names and literals reads, into `out`. */
const terms = (e, out) => {
  e = bare(e)
  if (typeof e === 'string') out.add(e)
  else if (Array.isArray(e) && (SUMS.has(e[0]) || SIGNS.has(e[0]))) for (let i = 1; i < e.length; i++) terms(e[i], out)
  return out
}
/** `f` of each node of `root` outside the closures it holds. */
const own = (root, f) => walkAst(root, { enter: (n) => { if (n[0] === '=>') return false; f(n) } })

/** The names bound once in `node`, each to what it is bound to. */
const boundOnce = (node) => {
  const out = new Map()
  own(node, (n) => { if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && n[i][0] === '=' && typeof n[i][1] === 'string') out.set(n[i][1], out.has(n[i][1]) ? null : n[i][2]) })
  // (a name's declaration is no write of it: isReassigned)
  for (const [name, value] of out) if (value === null || isReassigned(node, name)) out.delete(name)
  return out
}

/** The positions of `func` a copy takes as words, or null. `sites`: the arguments of the program's other calls of it. */
const positions = (func, sites) => {
  const params = func.sig?.params
  if (func.raw || func.rest || !func.body || !params?.length || func.sig.results.length > 1) return null
  const node = frameNode(func), calls = []
  own(node, (n) => { if (n[0] === '()' && n[1] === func.name) calls.push(siteArgs(n)) })
  if (!calls.length || nodeSize(func.body) > MOST || some(func.body, (n) => LOOP_OPS.has(n[0]))) return null
  const view = ctx.summary.at(func.sig), once = boundOnce(node)
  // (of an array, or of a typed one, whether it may be missing or not)
  const listed = (e) => { const t = tagOf(core(view.kindOfExpr(e))); return t === K.ARRAY || t === K.TYPED }
  const names = new Set(), work = []
  const reach = (e) => { for (const x of terms(e, new Set())) if (!names.has(x)) { names.add(x); work.push(x) } }
  own(node, (n) => { if (n[0] === '[]' && n.length === 3 && listed(n[1])) reach(n[2]) })
  while (work.length) {
    const x = work.pop(), k = params.findIndex((p) => p.name === x)
    if (once.has(x)) reach(once.get(x))
    if (k >= 0) for (const args of calls) if (args[k] !== undefined) reach(args[k])
  }
  const held = new Set()
  walkAst(node, { enter: (n) => { if (n[0] === '=>') some(n, (m) => { for (let i = 1; i < m.length; i++) if (typeof m[i] === 'string') held.add(m[i]); return false }) } })
  const out = []
  params.forEach((p, k) => {
    if (names.has(p.name) && !held.has(p.name) && func.defaults?.[p.name] == null && view.valOfExpr(p.name) === VAL.NUMBER &&
      !view.paramWordOf(func.name, k) && !isReassigned(node, p.name)) out.push(k)
  })
  if (out.every((k) => calls.every((a) => a[k] === params[k].name))) return null
  // (words already where each call hands on a word if it was handed one: the parameter is one as written)
  const all = new Set(out.map((k) => params[k].name)), none = new Map(), word = (e, names, once) => nrWord(numbersOf(e, names, once, WORD))
  for (let left = true; left;) {
    left = false
    for (const name of all) {
      const k = params.findIndex((p) => p.name === name)
      if (!calls.every((a) => word(a[k], all, once)) || !sites().every((a) => word(a[k], none, none))) { all.delete(name); left = true }
    }
  }
  const asked = out.filter((k) => !all.has(params[k].name))
  return asked.length ? asked : null
}

/** The numbers of `e` where each name in `words` holds one of `word` and `once` tells a name's one value; null for any. */
const numbersOf = (e, words, once, word = SHORT) => {
  e = bare(e)
  if (typeof e === 'string') return words.has(e) ? word : once.has(e) ? numbersOf(once.get(e), words, once, word) : null
  if (!Array.isArray(e)) return null
  if (e[0] == null) return typeof e[1] === 'number' ? nrPoint(e[1]) : null
  if (e.length === 2 && SIGNS.has(e[0])) { const a = numbersOf(e[1], words, once, word); return a && nrUnary(e[0], a) }
  if (e.length !== 3 || !SUMS.has(e[0]) && !BITS.has(e[0]) && e[0] !== '*') return null
  const a = numbersOf(e[1], words, once, word), b = numbersOf(e[2], words, once, word)
  return BITS.has(e[0]) || a && b ? nrBinary(e[0], a, b) : null
}
const within = (r) => r !== null && r.int && r.nz && !r.nan && r.lo >= -HALF && r.hi < HALF

/** Whether `e` reads names of the frame and literals alone: evaluated again, or after another argument, it is the same
 *  where nothing writes the names. */
const still = (e, steady) => { e = bare(e); return typeof e === 'string' ? steady(e) : Array.isArray(e) && (e[0] == null || (SUMS.has(e[0]) || SIGNS.has(e[0]) || e[0] === '*') && e.slice(1).every((x) => still(x, steady))) }

/** The call `n` of `func` made the choice between its copy `name` and it. `words`: the names of the scope that hold
 *  words, `once` those of one value; `temp` a new name for the scope, null where it takes none. */
const choose = (n, func, name, at, words, once, steady, temp) => {
  const args = siteArgs(n)
  if (args.some(isSpread) || at.some((k) => args[k] === undefined)) return false
  const ranges = new Map(at.map((k) => [k, numbersOf(args[k], words, once)]))
  // (a literal that is no word is none on every run)
  if (at.some((k) => { const r = ranges.get(k); return r !== null && (r.lo >= HALF || r.hi < -HALF || r.lo === r.hi && !within(r)) })) return false
  const sets = [], tests = [], given = args.slice(), handed = args.slice()
  for (let k = 0; k < args.length; k++) {
    const asked = ranges.has(k) && !within(ranges.get(k))
    if (!asked && still(args[k], steady)) continue
    let t = bare(args[k])
    if (!asked || typeof t !== 'string' || !steady(t)) {
      if (temp === null) return false
      t = temp()
      sets.push(['=', t, args[k]])
      given[k] = handed[k] = t
    }
    if (!asked) continue
    if (temp === null) return false
    const w = temp(), r = ranges.get(k)
    sets.push(['=', w, ['>>', ['<<', t, lit(2)], lit(2)]])
    tests.push(['===', w, t])
    if (!r?.nz) tests.push(['||', ['!==', t, lit(0)], ['>', ['/', lit(1), t], lit(0)]])
    handed[k] = w
  }
  if (!tests.length && !sets.length) { n[1] = name; return true }
  const call = (f, list) => callNode(f, ...list.map(cloneNode))
  const choice = tests.length ? ['?:', tests.reduce((a, b) => ['&&', a, b]), call(name, handed), call(func.name, given)] : call(name, handed)
  n.splice(0, n.length, ...sets.length ? sequence(...sets, choice) : choice)
  return true
}

/** The functions of the program something runs, but `but`. */
const others = (...but) => ctx.funcs.list.filter((f) => f.body && !f.raw && !but.includes(f) && ctx.summary.reaches(f.name))
/** The arguments of each call of `func` outside it, but those a dispatcher hands on: most are dropped once each call has its class. */
const sitesOf = (func, ast) => {
  const out = [], roots = [ast, ...ctx.module.moduleInits ?? [], ...others(func).filter((f) => !isDispatcher(f.name)).flatMap(frameRoots)]
  for (const root of roots) walkAst(root, { enter: (n) => { if (n[0] === '()' && n[1] === func.name) out.push(siteArgs(n)) } })
  return out
}

export const wordParams = (ast) => {
  let changed = false
  for (const func of others()) {
    const at = positions(func, () => sitesOf(func, ast))
    if (at === null) continue
    const copy = materializeVariant({ origin: func, name: `${func.name}$word`, kind: 'word-params', eligibleSites: [], fallback: func })
    const words = new Set(at.map((k) => copy.sig.params[k].name)), none = new Set()
    const rewrite = (root, f) => {
      // (a call in a parameter's default runs before the body the names are declared in: it stays)
      const node = f ? frameNode(f) : root, found = []
      own(f ? f.body : root, (n) => { if (n[0] === '()' && n[1] === func.name) found.push(n) })
      if (!found.length) return
      const once = boundOnce(node), temps = []
      const locals = new Set([...f?.sig.params.map((p) => p.name) ?? [], ...once.keys()])
      const steady = (x) => locals.has(x) && !isReassigned(node, x)
      const temp = f ? () => { const t = `${T}wp${freshId(ctx)}`; temps.push(['=', t, lit(0)]); return t } : null
      let took = false
      for (const n of found) if (choose(n, func, copy.name, at, f === copy ? words : none, once, steady, temp)) took = true
      if (temps.length && isBlockBody(f.body)) f.body[1].splice(1, 0, ['let', ...temps])
      else if (temps.length) f.body = ['{}', [';', ['let', ...temps], ['return', f.body]]]
      if (took && f) { invalidateProgramFactsCache(f.body); invalidateBodies([f.body]) }
    }
    rewrite(null, copy)
    for (const f of others(func, copy)) rewrite(null, f)
    for (const root of [ast, ...ctx.module.moduleInits ?? []]) rewrite(root, null)
    changed = true
  }
  return changed
}
