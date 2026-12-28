/**
 * An expression in a statement's place, its value read by nothing, is the statements it stands for:
 *
 *   w = m * 4, f = e[w]             w = m * 4; f = e[w]
 *   return s = e, r            →    s = e; return r
 *   if (n = xs.length, n > 1) …     n = xs.length; if (n > 1) …
 *   a && (b = 1, c = 2)             if (a) { b = 1; c = 2 }
 *   a ? f() : g()                   if (a) f(); else g()
 *
 * A minifier writes a list of statements as one expression, and what reads a list (a declaration
 * placed at its first write, settle-vars.js; a binding for each assignment, src/prepare/split-bindings.js;
 * a guard over the statements after it) found none. Runs on the parsed tree, ahead of every reader.
 *
 * @module jzify/steps
 */
import { copyNode, withLoc } from '../src/ast.js'

const isArr = Array.isArray
const ungroup = (n) => { while (isArr(n) && n[0] === '()' && n.length === 2) n = n[1]; return n }
// (what a statement may not open with keeps its parentheses: an object literal's brace is a block's there)
const KEPT = new Set(['{}', 'function', 'function*', 'class', 'async', 'let', 'str'])
const step = (n) => { const e = ungroup(n); return isArr(e) && KEPT.has(e[0]) ? ['()', e] : e }
// `import d, { n } from 'm'` parses as a comma
const imports = (n) => n.some(c => isArr(c) && (c[0] === 'import' || c[0] === 'from'))
const HEADED = new Set(['return', 'throw', 'if'])

/** The statements the statement `s` is: itself alone, or the steps it runs. */
const stepsOf = (s) => {
  const n = ungroup(s)
  if (!isArr(n)) return [s]
  const op = n[0]
  if (op === ',') return imports(n) ? [s] : n.slice(1).flatMap(c => stepsOf(step(c)))
  if (HEADED.has(op)) {
    const head = ungroup(n[1])
    if (!isArr(head) || head[0] !== ',') return [s]
    const last = copyNode(n)
    last[1] = head[head.length - 1]
    return [...head.slice(1, -1).flatMap(c => stepsOf(step(c))), ...stepsOf(last)]
  }
  if (op === '&&' && n.length === 3) return stepsOf(withLoc(['if', n[1], step(n[2])], n))
  if (op === '||' && n.length === 3) return stepsOf(withLoc(['if', ['!', n[1]], step(n[2])], n))
  if (op === '?') return stepsOf(withLoc(['if', n[1], step(n[2]), step(n[3])], n))
  return [s]
}

// `n` with its part `i` as `f` gives it, the node itself where nothing changed
const mapped = (n, f) => {
  let out = n
  for (let i = 1; i < n.length; i++) { const c = f(n[i], i); if (c !== n[i]) { if (out === n) out = copyNode(n); out[i] = c } }
  return out
}
const steps = (s) => { const own = stepsOf(s); return own.length === 1 ? [statement(own[0])] : own.map(statement) }
/** The statements of a body, written as a list or as the one it holds. */
const list = (b) => {
  if (!isArr(b)) return b
  if (b[0] !== ';') { const own = steps(b); return own.length === 1 ? own[0] : withLoc([';', ...own], b) }
  const own = b.slice(1).flatMap(steps)
  return own.length === b.length - 1 && own.every((s, i) => s === b[i + 1]) ? b : withLoc([';', ...own], b)
}
/** A statement that is an arm or a loop's body: a block where it is several. */
const arm = (s) => { const own = steps(s); return own.length === 1 ? own[0] : withLoc(['{}', [';', ...own]], s) }

// where a statement stands in one: the parts by their places, the rest expressions
const ARMS = { if: [2, 3], for: [2], 'for await': [2], while: [2], do: [1], ':': [2], label: [2] }
const LISTS = { '{}': 1, try: 1, catch: 2, finally: 1, case: 2, default: 1 }
const statement = (n) => {
  if (!isArr(n)) return n
  const arms = ARMS[n[0]], at = LISTS[n[0]]
  if (n[0] === ';') return list(n)
  if (arms) return mapped(n, (c, i) => arms.includes(i) ? arm(c) : expression(c))
  if (at) return mapped(n, (c, i) => i === at ? list(c) : i > at ? statement(c) : expression(c))
  if (n[0] === 'switch') return mapped(n, (c, i) => i === 1 ? expression(c) : statement(c))
  return expression(n)
}
// (a function's body is a list with no braces, an arrow's a block or a value)
const BODIES = { function: 3, 'function*': 3, get: 3, set: 3 }
const expression = (n) => {
  if (!isArr(n) || n[0] == null || n[0] === 'str') return n
  const body = BODIES[n[0]]
  if (body) return mapped(n, (c, i) => i === body ? list(c) : expression(c))
  if (n[0] === '=>') return mapped(n, (c, i) => i === 2 && isArr(c) && c[0] === '{}' ? statement(c) : expression(c))
  if (n[0] === 'static' && isArr(n[1]) && n[1][0] === '{}') return mapped(n, statement)
  return mapped(n, expression)
}

/** The module's tree with every statement a step of its own. */
export const intoSteps = list
