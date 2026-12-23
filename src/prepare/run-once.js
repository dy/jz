/**
 * A function that runs once, as the module starts, stands at the module's level.
 *
 *   const Mixer = (function (rate) {
 *     let phase = 0
 *     const step = (x) => …
 *     return { mix: (a, b) => …, reset () { phase = 0 } }
 *   })(48000)
 *     ⇓
 *   const rate = 48000
 *   let phase = 0
 *   const step = (x) => …
 *   const Mixer = { mix: (a, b) => …, reset () { phase = 0 } }
 *
 * A function made inside another is a closure: what the two share is read through a
 * record, it takes and answers floats alone, and is called through a table; a class
 * made inside one is a class of closures. A bundler's wrapper, a library's
 * `(function () { … })()` and a factory called once make every function of a program one
 * of those. Where a statement of the module's own calls the function and nothing else
 * can, its frame is made once and lives as long as the module: its names are the module's.
 *
 * The function's statements go where the statement calling it stood, a declaration for
 * each parameter ahead of them, and that statement reads the returned value in the
 * call's place. The call is the first thing the statement evaluates, so all of it is
 * done where it was. A name the module spells anywhere else, or one the language gives,
 * takes a new one (rename.js).
 *
 * A function stays one that returns ahead of its end, reads `arguments` or
 * `new.target`, takes a rest parameter or a spread argument, or makes no function that
 * outlives a call it is handed to: a sum over a loop's locals is better a function's.
 *
 * Runs on the source's own forms, ahead of jzify, which lowers a class by where it stands.
 *
 * @module prepare/run-once
 */
import { T, extractParams, classifyParam, PARAM_KIND, PARAM_NAME, PARAM_DEFAULT, PARAM_PATTERN, collectParamName, commaList, isUndefinedLiteral, literalString, moduleStmts, withLoc, MUTATE_OPS } from '../ast.js'
import { rename, identifiers } from './rename.js'
import { isGlobalName } from './state.js'

const isArr = Array.isArray
const leaf = (n) => !isArr(n) || n[0] == null || n[0] === 'str' || n[0] === '//'
const FNS = new Set(['=>', 'function', 'function*', 'class', 'get', 'set'])
const isDecl = (s) => isArr(s) && (s[0] === 'let' || s[0] === 'const' || s[0] === 'var')
const targetOf = (d) => isArr(d) && d[0] === '=' ? d[1] : d
const bare = (n) => { while (isArr(n) && n[0] === '()' && n.length === 2) n = n[1]; return n }
const fnOf = (n) => { n = bare(n); return isArr(n) && (n[0] === '=>' || n[0] === 'function') ? n : null }
const nothing = (n) => n == null || n === 'undefined' || isUndefinedLiteral(n) || isArr(n) && n[0] === 'void' && leaf(n[1])

// a name, a literal, a function, or an object or a list of them: nothing runs as it is made
const HELD = new Set(['{}', ',', '!', 'void', 'typeof'])
const inert = (n) => leaf(n) || n[0] === '=>' || n[0] === 'function' || n[0] === 'function*' ||
  (n[0] === ':' ? typeof n[1] === 'string' && inert(n[2]) : (HELD.has(n[0]) || n.length === 2 && (n[0] === '()' || n[0] === '[]' || n[0] === '-')) && n.every((c, i) => i === 0 || inert(c)))
// such a value that is surely not the undefined a parameter's default answers for
const given = (n) => { n = bare(n); return isArr(n) && n[0] !== ',' && !nothing(n) && inert(n) }

/** Whether code holds what only a function has: a `return` of its own, `arguments`, `new.target`. */
const owned = (n, arrow = false) => n === 'arguments' || !leaf(n) && (n[0] === 'new.target' || n[0] === 'return' && !arrow ||
  (n[0] === '=>' ? owned(n[1], true) || owned(n[2], true) : !FNS.has(n[0]) && n.some((c, i) => i > 0 && (i !== 2 || n[0] !== '.' && n[0] !== '?.') && owned(c, arrow))))

/** Whether a frame's code makes a function or a class that outlives a call it is handed to. */
const makes = (n, handed = false) => {
  if (leaf(n)) return false
  if (FNS.has(n[0])) return !handed
  if (n[0] !== '()' || n.length < 3) return n.some((c, i) => i > 0 && makes(c, handed && (n[0] === '()' || n[0] === ',')))
  const fn = fnOf(n[1])
  return (fn ? makes(fn[fn.length - 1]) : makes(n[1])) || makes(n[2], true)
}

/** The names a function's statements declare in its scope, a `var` wherever it stands in them. */
const declared = (stmts) => {
  const out = new Set()
  const vars = (n) => {
    if (leaf(n) || FNS.has(n[0])) return
    if (n[0] === 'var') for (let i = 1; i < n.length; i++) collectParamName(targetOf(n[i]), out)
    for (let i = 1; i < n.length; i++) vars(n[i])
  }
  for (const s of stmts) {
    const d = isArr(s) && s[0] === 'async' ? s[1] : s
    if (!isArr(d)) continue
    if (d[0] === 'let' || d[0] === 'const') for (let i = 1; i < d.length; i++) collectParamName(targetOf(d[i]), out)
    else if (FNS.has(d[0])) { if (typeof d[1] === 'string' && d[1]) out.add(d[1]) }
    else vars(d)
  }
  return out
}
/** The names code assigns, those it declares with a value among them. */
const written = (n, out) => {
  if (leaf(n)) return out
  if (MUTATE_OPS.has(n[0]) || n[0] === 'of' || n[0] === 'in') collectParamName(n[1], out)
  for (let i = 1; i < n.length; i++) written(n[i], out)
  return out
}

// Which operand a statement or an expression evaluates before it does anything else, 0 for none.
const FIRST = new Set(['()', '.', '?.', '[]', '?', ',', '!', '~', 'void', 'typeof', '||', '&&', '??', '+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=', 'instanceof', 'export', 'default', 'let', 'const', 'var'])
const isPattern = (n) => isArr(n) && (n[0] === '{}' || n[0] === '[]' && n.length === 2)
const firstAt = (n) => n[0] === '=' ? typeof n[1] === 'string' || isPattern(n[1]) ? 2 : 0 : FIRST.has(n[0]) ? 1 : 0
/** What `take` makes of the first call `s` runs that it takes, or null. */
const firstCall = (s, take) => {
  for (let at; !leaf(s); s = s[at]) {
    const got = s[0] === '()' && s.length === 3 ? take(s) : null
    if (got) return got
    if (!(at = firstAt(s))) break
  }
  return null
}
// `s` with `value` where its first `call` stood: a function there is an expression, never a declaration
const put = (s, call, value) => {
  const at = firstAt(s), out = withLoc(s.slice(), s)
  out[at] = s[at] !== call ? put(s[at], call, value) : s[0] === 'default' && isArr(value) && FNS.has(value[0]) ? ['()', value] : value
  return out
}
// a statement whose value nothing reads, down to what it evaluates
const UNREAD = new Set(['!', 'void', '+', '-', '~', 'typeof'])
const unread = (s) => { while (isArr(s) && s.length === 2 && (s[0] === '()' || UNREAD.has(s[0]))) s = s[1]; return s }

/** A statement of several as each of them, or null: a comma's operands, a declaration's names. */
const partsOf = (s) => {
  if (!isArr(s) || s.length < 2) return null
  if (s[0] === 'export') return partsOf(s[1])?.map(p => withLoc(['export', p], s)) ?? null
  return s.length < 3 ? null : s[0] === ',' ? s.slice(1) : isDecl(s) ? s.slice(1).map(d => withLoc([s[0], d], s)) : null
}

/** The module's statements, the frame of each function that runs once as the module starts among them.
 *  `named`: one called by its name too (a bundler's helper is asked for by the pass that links its modules first). */
export function runOnce(ast, named = true) {
  const list = moduleStmts(ast)
  if (!list || !list.some(s => firstCall(s, c => c) || partsOf(s)?.some(p => firstCall(p, c => c)))) return ast

  // How often the module spells each name, a statement's own count kept apart; the functions its statements declare.
  const SHARED = 1000, spelled = new Map(), fns = new Map()
  const tally = (s, by) => {
    const own = new Map(), share = (n) => { if (typeof n === 'string') own.set(n, SHARED); else if (isArr(n)) for (let i = 1; i < n.length; i++) share(n[i]) }
    const form = isArr(s) && (s[0] === 'export' || s[0] === 'import' || s[0] === 'from' || s[0] === ',' && !leaf(s[1]) && s[1][0] === 'import')
    const inner = form && s[0] === 'export' && isArr(s[1]) && (isDecl(s[1]) || FNS.has(s[1][0]) || s[1][0] === 'async' || s[1][0] === 'default') ? s[1] : null
    if (inner) { identifiers(inner, own, inner[0] !== 'default'); for (const n of declared([inner[0] === 'default' ? inner[1] : inner])) own.set(n, SHARED) }
    else if (form) share(s)
    else identifiers(s, own)
    for (const [name, n] of own) spelled.set(name, (spelled.get(name) ?? 0) + n * by)
  }
  const note = (s) => {
    tally(s, 1)
    if (!isArr(s)) return
    if (s[0] === 'function' && s[1]) fns.set(s[1], { at: s, fn: s })
    else if (isDecl(s) && s.length === 2 && isArr(s[1]) && typeof s[1][1] === 'string' && fnOf(s[1][2])) fns.set(s[1][1], { at: s, fn: fnOf(s[1][2]) })
  }
  list.forEach(note)
  const fresh = (n) => {
    const base = n.slice(n.lastIndexOf(T) + 1)
    for (let i = 0; ; i++) if (!spelled.has(`${base}_${i}`)) { spelled.set(`${base}_${i}`, 0); return `${base}_${i}` }
  }

  /** The function a call of the statement at `i` runs there and nowhere else, or null: `{ call, at, heads, body, value, own }`. */
  const once = (call, i) => {
    let callee = bare(call[1]), args = commaList(call[2]), at = null
    if (isArr(callee) && callee[0] === '.' && callee[2] === 'call' && (args[0] === 'this' || nothing(args[0]))) { callee = callee[1]; args = args.slice(1) }
    let fn = fnOf(callee)
    if (typeof bare(callee) === 'string' && named) {
      // (spelled where it is declared and here; a function's declaration may stand after)
      const decl = spelled.get(bare(callee)) === 2 ? fns.get(bare(callee)) : null
      if (!decl || decl.at !== decl.fn && list.indexOf(decl.at) > i) return null
      fn = decl.fn
      at = decl.at
    }
    if (!fn || args.some(a => a == null || isArr(a) && a[0] === '...') || !makes(fn[fn.length - 1]) && !args.some(fnOf)) return null
    const arrow = fn[0] === '=>', code = fn[fn.length - 1], block = !arrow || isArr(code) && code[0] === '{}'
    const inside = arrow ? isArr(code) ? code[1] : null : code
    const body = !block || inside == null ? [] : isArr(inside) && inside[0] === ';' ? inside.slice(1).filter(s => s != null) : [inside]
    const last = body[body.length - 1], returns = isArr(last) && last[0] === 'return'
    const value = !block ? code : returns ? body.pop()[1] : undefined
    while (literalString(body[0]) != null) body.shift()      // ('use strict')
    const params = extractParams(arrow ? fn[1] : fn[2])
    if (owned(value) || body.some(s => owned(s)) || params.some(p => owned(p))) return null

    // Each parameter a declaration: what its argument is, or its default where the argument is surely undefined.
    const names = declared(body), heads = [], sets = written([';', ...body, value ?? null], new Set()), patterns = params.map(classifyParam)
    // (a function's own name, a default's or a pattern's: read in a scope around the body's)
    const outer = identifiers([',', arrow || at === fn ? null : fn[1] || null, ...patterns.map(p => p[PARAM_DEFAULT] ?? null), ...patterns.map(p => p[PARAM_PATTERN] ?? null)], new Map(), false)
    if (!arrow && at !== fn && fn[1] && identifiers([';', ...body, value ?? null], new Map()).has(fn[1])) return null
    for (const n of names) if (outer.has(n)) return null
    if (args.slice(params.length).some(a => !inert(a))) return null
    for (let k = 0; k < params.length; k++) {
      const p = patterns[k], target = p[PARAM_NAME] ?? p[PARAM_PATTERN], plain = typeof target === 'string'
      let arg = args[k]
      if (p[PARAM_DEFAULT] !== undefined) if (nothing(arg)) arg = p[PARAM_DEFAULT]; else if (!given(arg)) return null
      // (a pattern reads its argument once every argument is made)
      if (p[PARAM_KIND] === 'rest' || !plain && args.slice(k + 1).some(a => !inert(a))) return null
      if (names.has(target) && body.some(s => isArr(s) && FNS.has(s[0]) && s[1] === target)) return null
      if (target === 'undefined' && nothing(arg) && !sets.has(target)) continue
      // (an argument is read among the module's names, a default among the function's)
      heads.push({ op: names.has(target) ? 'var' : plain && !sets.has(target) ? 'const' : 'let', target, arg: arg ?? 'undefined', own: arg !== args[k] })
    }
    for (const h of heads) collectParamName(h.target, names)
    return { call, at, heads, body, value, names, own: identifiers(fn, new Map(), false) }
  }

  let moved = false
  for (let i = 0; i < list.length; i++) {
    const s = list[i], parts = partsOf(s)
    if (parts?.some(p => firstCall(p, c => once(c, i)))) { tally(s, -1); parts.forEach(note); list.splice(i--, 1, ...parts); continue }
    const got = firstCall(s, c => once(c, i))
    if (!got) continue
    const { call, at, heads, body, own } = got, map = new Map()
    for (const n of got.names) if (spelled.get(n) > own.get(n) || n.includes(T) || isGlobalName(n)) map.set(n, fresh(n))
    const value = rename(got.value ?? 'undefined', map, false), alone = unread(s) === call
    const made = heads.map(h => withLoc([h.op, ['=', rename(h.target, map, false), h.own ? rename(h.arg, map, false) : h.arg]], call))
    for (const b of body) made.push(rename(b, map))
    if (!alone) made.push(put(s, call, value))
    else if (!inert(value)) made.push(['()', value])
    tally(s, -1)
    list.splice(i, 1, ...made)
    if (at) { tally(at, -1); const k = list.indexOf(at); list.splice(k, 1); if (k < i) i-- }
    made.forEach(note)
    // (what stands here now is read again: a factory a factory calls once)
    i--
    moved = true
  }
  return moved ? withLoc([';', ...list], ast) : ast
}
