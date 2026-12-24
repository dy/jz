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
import { rename, identifiers, loose, free, spells } from './rename.js'
import { leaf, bare, FNS, isDecl, firstAt, put, declarations, statements } from './sequences.js'
import { isGlobalName } from './state.js'

const isArr = Array.isArray
const targetOf = (d) => isArr(d) && d[0] === '=' ? d[1] : d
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

/** What `take` makes of the first call `s` runs that it takes, or null. */
const firstCall = (s, take) => {
  for (let at; !leaf(s); s = s[at]) {
    const got = s[0] === '()' && s.length === 3 ? take(s) : null
    if (got) return got
    if (!(at = firstAt(s))) break
  }
  return null
}
// a statement whose value nothing reads, down to what it evaluates
const UNREAD = new Set(['!', 'void', '+', '-', '~', 'typeof'])
const unread = (s) => { while (isArr(s) && s.length === 2 && (s[0] === '()' || UNREAD.has(s[0]))) s = s[1]; return s }

/** The function a statement declares and nothing beside it, `{ name, fn }`, or null. */
const functionIn = (s) => {
  if (!isArr(s)) return null
  if (s[0] === 'function') return s[1] ? { name: s[1], fn: s } : null
  const d = isDecl(s) && s.length === 2 ? s[1] : null, fn = isArr(d) && d[0] === '=' && typeof d[1] === 'string' ? fnOf(d[2]) : null
  return fn ? { name: d[1], fn } : null
}
/** The code of a module's statement: all of it, what an `export` declares or hands on, null for one that only names bindings. */
const codeOf = (s) => {
  if (!isArr(s)) return s
  if (s[0] === 'export') return isArr(s[1]) && (isDecl(s[1]) || FNS.has(s[1][0]) || s[1][0] === 'async' || s[1][0] === 'default') ? s[1] : null
  return s[0] === 'import' || s[0] === 'from' || s[0] === ',' && !leaf(s[1]) && s[1][0] === 'import' ? null : s
}
/** A statement a sequence comes first in as the statements it is, or null. */
const partsOf = (s) => { const list = statements(s); return list.length > 1 ? list : null }
/** The statements of a list, a declaration of several names as one of each. */
const separate = (list) => list.flatMap(s => declarations(s) ?? [s])

/** The module's statements, the frame of each function that runs once as the module starts among them.
 *  `named`: one called by its name too (a bundler's helper is asked for by the pass that links its modules first). */
export function runOnce(ast, named = true) {
  const list = separate(moduleStmts(ast) ?? [])
  if (!list.some(s => firstCall(s, c => c) || partsOf(s)?.some(p => firstCall(p, c => c)))) return ast

  // How often the module spells each name, a statement's own count kept apart; the functions its statements declare.
  const SHARED = 1000, spelled = new Map(), fns = new Map()
  const tally = (s, by) => {
    const own = new Map(), share = (n) => { if (typeof n === 'string') own.set(n, SHARED); else if (isArr(n)) for (let i = 1; i < n.length; i++) share(n[i]) }
    const code = codeOf(s)
    if (code == null) share(s)
    else identifiers(code, own, code[0] !== 'default')
    if (code !== s && code != null) for (const n of declared([code[0] === 'default' ? code[1] : code])) own.set(n, SHARED)
    for (const [name, n] of own) spelled.set(name, (spelled.get(name) ?? 0) + n * by)
  }
  const note = (s) => {
    tally(s, 1)
    if (!isArr(s)) return
    const f = functionIn(s)
    if (f) fns.set(f.name, { at: s, fn: f.fn })
  }
  list.forEach(note)
  const fresh = (n) => {
    const base = n.slice(n.lastIndexOf(T) + 1)
    for (let i = 0; ; i++) if (!spelled.has(`${base}_${i}`)) { spelled.set(`${base}_${i}`, 0); return `${base}_${i}` }
  }

  // Whether the module's own binding of a name stands twice in it, another scope's of the name being none (a minifier's
  // `e` is a parameter everywhere): settled once for a name, since a frame that moves brings none the module spells.
  const pairs = new Map()
  const twice = (name) => {
    const n = spelled.get(name)
    if (n <= 2 || n >= SHARED) return n === 2
    if (!pairs.has(name)) pairs.set(name, list.reduce((k, s) => k > 2 ? k : k + loose(codeOf(s), name), 0) === 2)
    return pairs.get(name)
  }

  /** The function a call of the statement at `i` runs there and nowhere else, or null: `{ call, at, heads, body, value, own }`. */
  const once = (call, i) => {
    let callee = bare(call[1]), args = commaList(call[2]), at = null
    if (isArr(callee) && callee[0] === '.' && callee[2] === 'call' && (args[0] === 'this' || nothing(args[0]))) { callee = callee[1]; args = args.slice(1) }
    let fn = fnOf(callee)
    if (typeof bare(callee) === 'string' && named) {
      // (read where it is declared and here; a function's declaration may stand after)
      const decl = fns.get(bare(callee))
      if (!decl || decl.at !== decl.fn && list.indexOf(decl.at) > i) return null
      fn = decl.fn
      at = decl.at
    }
    if (!fn || args.some(a => a == null || isArr(a) && a[0] === '...') || !makes(fn[fn.length - 1]) && !args.some(fnOf) || at && !twice(bare(callee))) return null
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
    const stmts = separate(made)
    list.splice(i, 1, ...stmts)
    if (at) { tally(at, -1); const k = list.indexOf(at); list.splice(k, 1); if (k < i) i-- }
    stmts.forEach(note)
    // (what stands here now is read again: a factory a factory calls once)
    i--
    moved = true
  }
  return moved ? withLoc([';', ...list], ast) : ast
}

// The names an import statement binds, `local → [specifier, name]`, `*` a namespace's; null for another statement.
const importOf = (s) => {
  if (codeOf(s) !== null || s[0] === 'export') return null
  const from = s[0] === ',' ? s[2] : isArr(s[1]) && s[1][0] === 'from' ? s[1] : null, names = new Map()
  if (from === null) return names
  const spec = from[2][1], what = from[1]
  if (s[0] === ',') names.set(s[1][1], [spec, 'default'])
  if (typeof what === 'string') names.set(what, [spec, 'default'])
  else if (what[0] === 'as') names.set(what[2], [spec, '*'])
  else for (const it of commaList(what[1])) if (it != null) names.set(isArr(it) ? it[2] : it, [spec, isArr(it) ? it[1] : it])
  return names
}
const listed = (items) => ['{}', items.length === 1 ? items[0] : [',', ...items]]
const aliased = (name, as) => name === as ? name : ['as', name, as]
const importing = (spec, names) => ['import', names.length ? ['from', names[0][1] === '*' ? ['as', '*', names[0][0]] : listed(names.map(([local, name]) => aliased(name, local))), [null, spec]] : [null, spec]]
/** What a module exports, `name → { by, local }`: the statement that does and the binding it names, null for a value's. A re-export is none of its own. */
const exportsOf = (list) => {
  const out = new Map()
  for (const by of list) {
    const d = isArr(by) && by[0] === 'export' ? by[1] : null
    if (!isArr(d) || d[0] === 'from') continue
    if (d[0] === 'default') out.set('default', { by, local: typeof d[1] === 'string' ? d[1] : functionIn(d[1])?.name ?? null })
    else if (d[0] === '{}') { for (const it of commaList(d[1])) if (it != null) out.set(isArr(it) ? it[2] : it, { by, local: isArr(it) ? it[1] : it }) }
    else for (const n of declared([d])) out.set(n, { by, local: n })
  }
  return out
}
const bindingsOf = (list) => {
  const out = new Map()
  for (const n of declared(list.map(s => { const c = codeOf(s); return isArr(c) && c[0] === 'default' ? c[1] : c }))) out.set(n, null)
  for (const s of list) for (const [local, from] of importOf(s) ?? []) out.set(local, from)
  return out
}
// How many times a module's own code and the names it exports stand for its binding of `name`.
const stands = (list, name) => list.reduce((k, s) => {
  const code = codeOf(s)
  if (code !== null) return k + loose(code, name)
  return s[0] === 'export' && s[1][0] === '{}' ? k + commaList(s[1][1]).filter(it => (isArr(it) ? it[1] : it) === name).length : k
}, 0)
const frameOf = (fn) => { const last = fn[fn.length - 1], code = fn[0] !== '=>' ? last : isArr(last) && last[0] === '{}' ? last[1] : null; return isArr(code) && code[0] === ';' ? code.slice(1) : [code] }
/** The statement of a module's that runs a call of `name` once: its own, or the declaration of a function so called that calls it; -1 for none. */
const siteOf = (list, name, seen = new Set([name])) => {
  const calls = (c) => { const f = bare(c[1]); return f === name || isArr(f) && f[0] === '.' && f[1] === name && f[2] === 'call' ? c : null }
  const runs = (s) => { const code = codeOf(s); return code !== null && (firstCall(code, calls) || partsOf(code)?.some(p => firstCall(p, calls))) }
  const own = list.findIndex(runs)
  return own >= 0 ? own : list.findIndex(s => {
    const f = functionIn(codeOf(s))
    return f !== null && !seen.has(f.name) && frameOf(f.fn).some(runs) && stands(list, f.name) === 2 && siteOf(list, f.name, new Set([...seen, f.name])) >= 0
  })
}

// (`import(…)`, `import.meta`: its module's)
const imports = (n) => n === 'import' || !leaf(n) && (n[0] === 'import' || n.some((c, i) => i > 0 && imports(c)))

/**
 * A factory that one module exports and another calls, once and nowhere else, is declared where it is
 * called: `runOnce` then finds it as it finds a module's own.
 *
 * What its code reads of its own module comes along as an import, under a new name where the caller
 * spells that one: a binding of that module's, which exports it for this, or one it imports, from where
 * it came. A factory stays that assigns such a name, imports as it runs, or reads a name of the
 * language's that the caller binds; and one its module hands on in another way: to a second import,
 * a namespace, a re-export, an `import()`.
 *
 * `modules`: the program's modules but the first, `[specifier, tree]`, a tree replaced where it changes.
 */
export function bringFactories(entry, modules) {
  const mods = [{ list: separate(moduleStmts(entry) ?? []), pair: null }], bySpec = new Map(), uses = new Map(), whole = new Set()
  for (const pair of modules) if (!pair[0].startsWith('jz:')) { const m = { list: separate(moduleStmts(pair[1]) ?? []), pair }; mods.push(m); bySpec.set(pair[0], m) }
  if (!bySpec.size) return entry
  const use = ([spec, name], k) => { const key = `${spec} ${name}`; uses.set(key, (uses.get(key) ?? 0) + k); return uses.get(key) }
  // (`import(…)`: a statement of its own, or a call)
  const dynamic = (n) => {
    if (leaf(n)) return
    const asked = n[0] === '()' && n[1] === 'import' ? n[2] : n[0] === 'import' && isArr(n[1]) && n[1][0] === '()' ? n[1][1] : null
    if (asked !== null) whole.add(isArr(asked) && asked[0] == null ? asked[1] : '*')
    for (let i = 1; i < n.length; i++) dynamic(n[i])
  }
  for (const { list } of mods) for (const s of list) {
    dynamic(s)
    for (const from of importOf(s)?.values() ?? []) from[1] === '*' ? whole.add(from[0]) : use(from, 1)
    if (isArr(s) && s[0] === 'export' && isArr(s[1]) && s[1][0] === 'from') whole.add(s[1][2][1])
  }

  const exportsIn = (m) => m.exports ??= exportsOf(m.list)
  const bring = (to, local, source) => {
    const from = bySpec.get(source[0]), given = from && !whole.has('*') && !whole.has(source[0]) && use(source, 0) === 1 ? exportsIn(from).get(source[1]) : null
    if (!given) return false
    const at = given.local === null ? given.by : from.list.find(s => functionIn(codeOf(s))?.name === given.local) ?? given.by
    const code = codeOf(at), fn = isArr(code) && code[0] === 'default' ? fnOf(code[1]) : functionIn(code)?.fn
    const site = fn && makes(fn[fn.length - 1]) && !imports(fn) ? siteOf(to.list, local) : -1
    if (site < 0 || stands(to.list, local) !== 1 || given.local !== null && stands(from.list, given.local) !== (at === given.by ? 1 : 2)) return false

    const own = bindingsOf(from.list), theirs = bindingsOf(to.list), sets = written(fn, new Set()), map = new Map(), needs = []
    for (const n of identifiers(fn, new Map(), false).keys()) {
      const its = own.has(n)
      if (!its && !theirs.has(n) || !free(fn, n, false)) continue
      if (!its || sets.has(n) || own.get(n) === null && ![undefined, n].includes(exportsIn(from).get(n)?.local)) return false
      needs.push(n)
    }
    for (const n of needs) {
      let as = n
      for (let i = 0; to.list.some(s => spells(s, as)) || as !== n && spells(fn, as); i++) as = `${n}_${i}`
      if (as !== n) map.set(n, as)
    }
    // (its declaration goes, and the name that handed it on)
    const drop = (list, s, by) => { const i = list.indexOf(s); if (by) list[i] = by; else list.splice(i, 1) }
    drop(from.list, at)
    if (given.by !== at) {
      const rest = given.by[1][0] === '{}' ? commaList(given.by[1][1]).filter(it => (isArr(it) ? it[1] : it) !== given.local) : []
      drop(from.list, given.by, rest.length ? ['export', listed(rest)] : null)
    }
    const brought = needs.map(n => {
      const it = own.get(n) ?? [source[0], n]
      if (own.get(n) === null) { if (!exportsIn(from).has(n)) from.list.push(['export', listed([n])]) }
      else if (stands(from.list, n) === 0) { const s = from.list.find(s => importOf(s)?.has(n)); drop(from.list, s, importing(it[0], [...importOf(s)].filter(([l]) => l !== n).map(([l, [, name]]) => [l, name]))); use(it, -1) }
      use(it, 1)
      if (it[1] === '*') whole.add(it[0])
      return importing(it[0], [[map.get(n) ?? n, it[1]]])
    })
    const value = rename(fn[0] === 'function' ? withLoc(['function', '', ...fn.slice(2)], fn) : fn, map, false)
    to.list.splice(site, 0, withLoc(['const', ['=', local, value]], at))
    // (where its module was imported: what the program runs first stays first)
    const s = to.list.find(s => importOf(s)?.has(local))
    to.list.splice(to.list.indexOf(s), 1, importing(source[0], [...importOf(s)].filter(([l]) => l !== local).map(([l, [, name]]) => [l, name])), ...brought)
    from.moved = to.moved = true
    from.exports = to.exports = null
    return true
  }
  for (const to of mods) for (let again = true; again;) {
    again = false
    for (const s of to.list) { for (const [local, source] of importOf(s) ?? []) if (bring(to, local, source)) { again = true; break } if (again) break }
  }
  for (const m of mods) if (m.moved && m.pair) m.pair[1] = withLoc([';', ...m.list], m.pair[1])
  return mods[0].moved ? withLoc([';', ...mods[0].list], entry) : entry
}
