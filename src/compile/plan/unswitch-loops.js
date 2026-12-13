/**
 * A loop that tests a name it never writes runs as two copies, one for each
 * answer: `if (c) { loop, c true } else { loop, c false }`. Each copy keeps
 * the arms of the tests its answer takes and drops the others, and gives its
 * own declarations fresh names, so a value a copy computes has the kind its
 * arm gives it: in a kernel taking a mono buffer or a list of channels,
 * `let x = stereo ? (L[i] + R[i]) * 0.5 : L[i]` is a number in the stereo copy,
 * and `x + lp` adds numbers there.
 *
 * The name is a local of the function (a parameter or a declaration outside
 * the loop) no closure names; the tests are an `if` or a `?:` of the name or
 * its `!`. The name's truth at the loop's entry is its truth at every test in
 * it, the loop never writing it. A loop nested in another comes first, on a
 * name the outer loop may declare or write: a callee's loop its caller's loop
 * inlined (a converter called per round) tests the callee's flag inside the
 * round. The walk, the loops it admits and the copies are plan/versions.js's,
 * a copy of at most 800 nodes.
 *
 * @module compile/plan/unswitch-loops
 */
import { ctx } from '../../ctx.js'
import { walkAst } from '../../ast.js'
import { mutatesAny } from './common.js'
import { copyLoop, versionLoops } from './versions.js'

const TESTS = new Set(['if', '?:', '?'])
const MAX_SIZE = 800

/** The name a test reads, and whether through `!`. */
const tested = (t) => typeof t === 'string' ? { name: t, not: false }
  : Array.isArray(t) && t[0] === '!' && t.length === 2 && typeof t[1] === 'string' ? { name: t[1], not: true } : null

/** Keep, in `node`, the arms of the tests of `name` that `truth` takes. */
const fold = (node, name, truth) => {
  if (!Array.isArray(node)) return
  for (let j = 1; j < node.length; j++) {
    const c = node[j]
    if (!Array.isArray(c)) continue
    const t = TESTS.has(c[0]) ? tested(c[1]) : null
    if (t?.name === name) {
      // the arm taken; an `if` with none leaves an empty statement
      const arm = (truth !== t.not ? c[2] : c[3]) ?? null
      if (arm == null && node[0] === ';' && node.length > 2) node.splice(j, 1)
      else node[j] = arm
      j--
      continue
    }
    if (c[0] !== '=>') fold(c, name, truth)
  }
}

/** The loop's answers to the first name it tests and never writes (plan/versions.js): a copy for each. */
const unswitch = (loop, at) => {
  let name = null
  walkAst(loop, { enter: (n) => {
    if (name != null || n[0] === '=>') return false
    const t = TESTS.has(n[0]) ? tested(n[1]) : null
    if (t && at.locals.has(t.name) && !at.inner.has(t.name) && !at.captured.has(t.name) && !ctx.funcs.names.has(t.name) && !mutatesAny(loop, new Set([t.name]))) name = t.name
  } })
  if (name == null) return null
  const copy = (truth) => {
    const out = copyLoop(loop, 'sw', at.inner)
    fold(out, name, truth)
    return out
  }
  return { arms: [[name, [copy(true)]], [null, [copy(false)]]] }
}

export const unswitchLoops = () => ctx.transform.optimize?.unswitchLoops !== false && versionLoops(unswitch, MAX_SIZE)
