/**
 * A name that holds null, undefined or a truth value for good is that literal where it is read.
 *
 * `const NO_TASK = null` gives a program's missing value a name, and `next !== NO_TASK` is then a comparison of two
 * values of no known identity: the kinds say that one of them is missing, not that it is null, so the test proved
 * nothing of `next` and compared the two by the runtime. Read as the literal it is the test of null every later pass
 * knows, and a flag (`const TRACING = false`) decides the arms it guards. The summary proves which names hold one
 * (index.js `heldAtoms`: one definition, no read that finds it missing); a number's reads are folded by the emitter,
 * which keeps the name (scope.js holdModuleNumbers).
 *
 * The name keeps its declaration, which the host may read, and stays where it is no value read: a store's target, a
 * receiver and a callee (an error the name's own emission reports).
 *
 * @module compile/plan/held-atoms
 */
import { ctx } from '../../ctx.js'
import { FLIPPED, MUTATE_OPS, cloneNode } from '../../ast.js'
import { invalidateRewrittenBody } from '../analyze/body-facts.js'

const EQUALITY = new Set(['===', '!==', '==', '!='])
/** The first operand of these is a name, a receiver or a callee, or a text; a declaration's bare names are no reads. */
const NAMED = new Set(['.', '[]', '()', 'new', '...', ':', 'label', 'break', 'continue', '__own'])
const OPAQUE = new Set(['str', 'import', 'export', 'let', 'const', '{}'])

const isLiteral = (n) => Array.isArray(n) && (n[0] == null || n[0] === 'bool' || n[0] === 'str')

/** Every read of a name of `atoms` in `n` as its literal, in place; whether there was one. (A parameter's name and a
 *  catch's are none of them: neither has one definition.) */
function readAtoms(n, atoms) {
  if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return false
  const op = n[0]
  let any = false
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (Array.isArray(c)) { if (readAtoms(c, atoms)) any = true; continue }
    if (typeof c !== 'string' || OPAQUE.has(op) || i === 1 && (NAMED.has(op) || MUTATE_OPS.has(op)) || i === 2 && op === '.') continue
    const lit = atoms.get(c)
    if (lit === undefined) continue
    n[i] = cloneNode(lit)
    any = true
  }
  // (the literal stands on the right, as the front writes one: normalize.js)
  if (any && EQUALITY.has(op) && n.length === 3 && isLiteral(n[1]) && !isLiteral(n[2])) { const l = n[1]; n[1] = n[2]; n[2] = l; n[0] = FLIPPED.get(op) }
  return any
}

/** Plan step: the reads of every name the summary holds to such a literal. */
export function holdAtoms(ast) {
  // (an exported name's global the host may store to: it stays the name)
  const atoms = new Map()
  for (const [name, lit] of ctx.summary?.heldAtoms ?? []) if (ctx.funcs.exports?.[name] == null) atoms.set(name, lit)
  if (!atoms.size) return false
  let changed = false
  for (const f of ctx.funcs.list) {
    if (f.raw) continue
    if (f.defaults) for (const p of Object.keys(f.defaults)) {
      const d = f.defaults[p]
      if (typeof d === 'string') { if (atoms.has(d)) { f.defaults[p] = cloneNode(atoms.get(d)); changed = true } }
      else if (readAtoms(d, atoms)) changed = true
    }
    if (typeof f.body === 'string' || !readAtoms(f.body, atoms)) continue
    invalidateRewrittenBody(f.body)
    changed = true
  }
  for (const root of [ast, ...(ctx.module.moduleInits ?? [])]) if (readAtoms(root, atoms)) changed = true
  return changed
}
