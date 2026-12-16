/**
 * switch → if/else + fall-through lowering.
 * @module jzify/switch
 */

import { withLoc } from '../src/ast.js'
import { LEN, guardList } from '../src/list-form.js'

/** Flatten a switch clause body to a single node, dropping ASI position markers.
 * Unlike a plain statement list this keeps any `break` intact — transformSwitch
 * needs the breaks to gate fall-through; it rewrites them to a sticky flag. */
export function normalizeCaseBody(body) {
  if (!Array.isArray(body) || body[0] !== ';') return body
  const stmts = body.slice(1).filter(s => s != null && typeof s !== 'number')
  return stmts.length === 0 ? null : stmts.length === 1 ? stmts[0] : [';', ...stmts]
}

const SWITCH_BREAK_BOUNDARIES = new Set(['for', 'while', 'do', 'switch', '=>', 'function', 'class'])
// A labeled `break L` keeps its target: a block or loop inside the case, or one
// around the switch. A label on the switch itself wraps the lowered statements,
// so `break S` still leaves them all.
const switchBreak = (node) => node[0] === 'break' && node[1] == null

function hasOwnSwitchBreak(node) {
  if (!Array.isArray(node)) return false
  if (switchBreak(node)) return true
  if (SWITCH_BREAK_BOUNDARIES.has(node[0])) return false
  for (let i = 1; i < node.length; i++) if (hasOwnSwitchBreak(node[i])) return true
  return false
}

// What a node rewrites to stands at its source position (ast.js withLoc).
function rewriteSwitchBreaks(node, flag) { return withLoc(rewriteSwitchBreaksNode(node, flag), node) }
function rewriteSwitchBreaksNode(node, flag) {
  if (!Array.isArray(node)) return node
  const op = node[0]
  if (switchBreak(node)) return ['=', flag, [null, true]]
  if (SWITCH_BREAK_BOUNDARIES.has(op)) return node

  if (op === ';') {
    const out = []
    const stmts = node.slice(1)
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]
      out.push(rewriteSwitchBreaks(stmt, flag))
      if (hasOwnSwitchBreak(stmt) && i < stmts.length - 1) {
        const tail = rewriteSwitchBreaks([';', ...stmts.slice(i + 1)], flag)
        out.push(['if', ['!', flag], tail])
        break
      }
    }
    return out.length === 0 ? null : out.length === 1 ? out[0] : [';', ...out]
  }

  return node.map((part, i) => i === 0 ? part : rewriteSwitchBreaks(part, flag))
}

const LEAVES = new Set(['break', 'continue', 'return', 'throw'])
// The statements of a list or a block that run, position markers and empty slots aside.
const stmtsOf = (s) => !Array.isArray(s) ? [] : s[0] === ';' ? s.slice(1).filter(x => x != null && typeof x !== 'number')
  : s[0] === '{}' ? stmtsOf(s[1]) : [s]
// Whether a clause's body cannot complete normally: its last statement leaves (through blocks, and
// through both arms of an if), so control never falls into the next clause.
const exits = (s) => {
  if (!Array.isArray(s)) return false
  if (LEAVES.has(s[0])) return true
  if (s[0] === ';' || s[0] === '{}') { const a = stmtsOf(s); return a.length > 0 && exits(a[a.length - 1]) }
  return s[0] === 'if' && s.length > 3 && exits(s[2]) && exits(s[3])
}
// The body without its last statement where that is the switch's own `break` (through blocks):
// an arm of the chain ends the chain by completing.
const dropTailBreak = (s) => {
  if (!Array.isArray(s)) return s
  if (switchBreak(s)) return null
  if (s[0] === '{}') return withLoc(['{}', dropTailBreak(s[1])], s)
  if (s[0] !== ';') return s
  let k = s.length - 1
  while (k > 0 && (s[k] == null || typeof s[k] === 'number')) k--
  if (k < 1) return s
  const tail = dropTailBreak(s[k])
  const out = withLoc([...s.slice(0, k), ...(tail == null ? [] : [tail])], s)
  const rest = out.slice(1).filter(x => x != null && typeof x !== 'number')
  return rest.length === 0 ? null : rest.length === 1 ? rest[0] : out
}
const isLiteral = (n) => Array.isArray(n) && n[0] == null

/** A switch no clause of which falls into the next, as an else-if chain: the groups of labels
 *  (a clause with no body shares the next clause's) in source order, each its labels' `===` tests
 *  joined by `||`, then the default's body as the last else. The labels are compared in the order
 *  JavaScript compares them (every case before and after the default, then the default), and the
 *  discriminant once, so the chain is the switch. Null where a clause falls through, or where the
 *  default shares a clause with labels and is not the last (its labels would be tested in its place
 *  and again by the else): the two-phase form takes those. */
function switchChain(tmp, cases, labels, bodies, names) {
  const groups = []
  let cur = { tests: [], dflt: false, body: null }
  for (let i = 0; i < cases.length; i++) {
    if (cases[i][0] === 'case') cur.tests.push(labels[i]); else cur.dflt = true
    if (bodies[i] == null) continue
    cur.body = bodies[i]
    groups.push(cur)
    cur = { tests: [], dflt: false, body: null }
  }
  if (cur.tests.length || cur.dflt) groups.push(cur)
  for (let g = 0; g < groups.length - 1; g++) if (!exits(groups[g].body)) return null
  const last = groups.length - 1
  for (let g = 0; g < groups.length; g++)
    if (groups[g].dflt && groups[g].tests.length && (g !== last || !groups[g].tests.every(isLiteral))) return null
  // (a `break` inside an arm sets a flag that gates the rest of the arm, as in the two-phase form:
  // a label around the chain would stand in a loop's body where the flag is a local)
  let flag = null
  const armOf = (g) => {
    const body = dropTailBreak(groups[g].body)
    if (body == null) return ['{}', null]
    return hasOwnSwitchBreak(body) ? rewriteSwitchBreaks(body, flag ??= names.switchBreak()) : body
  }
  const links = [], d = groups.findIndex(g => g.dflt)
  for (let g = 0; g < groups.length; g++) {
    if (g === d) continue
    const test = groups[g].tests.map(t => ['===', tmp, t]).reduce((a, t) => ['||', a, t])
    links.push(['if', test, armOf(g)])
  }
  const elseArm = d >= 0 ? armOf(d) : null
  let chain
  if (links.length > LEN) chain = guardList(links, elseArm, names.switchLabel, null, 'label')
  else if (!links.length) chain = elseArm ?? ['{}', null]
  else {
    for (let k = links.length - 1; k > 0; k--) links[k - 1].push(links[k])
    if (elseArm != null) links[links.length - 1].push(elseArm)
    chain = links[0]
  }
  return flag ? [';', ['let', ['=', flag, [null, false]]], chain] : chain
}

/** Transform a switch into structured control flow with faithful fall-through.
 *
 * A switch no clause of which falls through is an else-if chain (switchChain): a
 * dispatch compares the discriminant until a label matches and runs one body, as an
 * interpreter's opcode switch does every step, where the two-phase form below tested
 * every clause's guard after the compare.
 *
 * A pure if/else-if chain (the former lowering) can't express fall-through,
 * stacked labels, or a `default` clause that isn't last \u2014 it ran only the first
 * matching body. The correct model is two-phase, evaluated once with no goto:
 *
 *   1. ENTRY \u2014 compare the discriminant against each `case` label in source
 *      order; the first `===` match fixes the entry index. No case matches \u2192
 *      entry = the `default` clause's source index (or past-end if none).
 *   2. RUN \u2014 walk clauses in source order; `entry <= i` runs clause i, so every
 *      clause from the entry onward executes (fall-through). A `break` flips the
 *      sticky `brk` flag (via rewriteSwitchBreaks) and gates the rest.
 *
 * The discriminant is bound to a temp only when re-reading it isn't free/safe; a
 * bare identifier is compared directly \u2014 a synthetic temp would shed its STRING
 * val-type and mis-fold string `case`s to `false` under strict-=== folding. */
export function createSwitchLowering(transform, transformStatement, names) {
  return function transformSwitch(discriminant, cases) {
  const disc = transform(discriminant)
  const simple = typeof disc === 'string' || (Array.isArray(disc) && disc[0] == null)
  const tmp = simple ? disc : names.switchDisc()

  const n = cases.length
  let defaultIdx = -1
  const bodies = cases.map((c, i) => {
    if (c[0] === 'default') { defaultIdx = i; return transformStatement(c[1]) }
    return transformStatement(c[2])
  })
  const labels = cases.map(c => c[0] === 'case' ? transform(c[1]) : null)

  const stmts = []
  if (!simple) stmts.push(['let', ['=', tmp, disc]])
  const chain = switchChain(tmp, cases, labels, bodies, names)
  if (chain) return stmts.length ? [';', ...stmts, ...(chain[0] === ';' ? chain.slice(1) : [chain])] : chain

  const start = names.switchStart()
  const needsBreakFlag = cases.some(c => hasOwnSwitchBreak(c[0] === 'case' ? c[2] : c[1]))
  const brk = needsBreakFlag ? names.switchBreak() : null

  // Phase 1 \u2014 entry index. Init to default's position (or n = "no clause runs"),
  // then let the first matching label override it via an if/else-if chain, past
  // LEN labels the guard list of the same meaning (src/list-form.js).
  stmts.push(['let', ['=', start, [null, defaultIdx >= 0 ? defaultIdx : n]]])
  const links = []
  for (let i = n - 1; i >= 0; i--) {
    if (cases[i][0] !== 'case') continue
    links.push(['if', ['===', tmp, labels[i]], ['=', start, [null, i]]])
  }
  links.reverse()
  if (links.length > LEN) stmts.push(guardList(links, null, names.switchLabel, null, 'label'))
  else if (links.length) {
    for (let k = links.length - 1; k > 0; k--) links[k - 1].push(links[k])
    stmts.push(links[0])
  }
  if (brk) stmts.push(['let', ['=', brk, [null, false]]])

  // Phase 2 \u2014 run clauses from the entry index, falling through until a break.
  for (let i = 0; i < n; i++) {
    if (bodies[i] == null) continue
    const body = brk ? rewriteSwitchBreaks(bodies[i], brk) : bodies[i]
    const reached = ['<=', start, [null, i]]
    stmts.push(['if', brk ? ['&&', ['!', brk], reached] : reached, body])
  }
  return [';', ...stmts]
  }
}
