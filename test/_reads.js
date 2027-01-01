// What a function of the compiler's own source reaches: each file's top level as a graph, a declaration an edge to
// every top-level name it reads free, an import followed into the file that declares it. test/pass-table.js holds
// the pass table's facts against it.
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { parse } from 'acorn'

const FILES = new Map()
const key = (n) => n.type === 'MemberExpression' && !n.computed ? 'property' : n.type === 'Property' && !n.computed && !n.shorthand ? 'key' : n.type === 'PropertyDefinition' || n.type === 'MethodDefinition' ? 'key' : ''
/** The names a pattern binds. */
const bound = (p, out = []) => {
  if (p?.type === 'Identifier') out.push(p.name)
  else for (const q of p?.properties ?? p?.elements ?? [p?.left ?? p?.argument ?? p?.value].filter(Boolean)) bound(q, out)
  return out
}
/** The names `node` reads and declares none of (a name it declares anywhere within is its own). */
const free = (node) => {
  const used = new Set(), own = new Set()
  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.type === 'Identifier') { used.add(n.name); return }
    if (n.type === 'VariableDeclarator') bound(n.id).forEach(x => own.add(x))
    if (n.params) n.params.forEach(p => bound(p).forEach(x => own.add(x)))
    if (n.type === 'CatchClause') bound(n.param).forEach(x => own.add(x))
    if (n.type?.startsWith('Function') && n.id) own.add(n.id.name)
    const skip = key(n)
    for (const k in n) if (k !== skip && k !== 'type' && k !== 'start' && k !== 'end') walk(n[k])
  }
  walk(node)
  return [...used].filter(n => !own.has(n))
}
/** A file's top level: `own`, name to { code, free }, and `from`, name to [file, the name there]. */
const file = (path) => {
  if (FILES.has(path)) return FILES.get(path)
  const src = readFileSync(path, 'utf8'), own = new Map(), from = new Map(), f = { src, own, from }
  FILES.set(path, f)
  const put = (name, n) => own.set(name, { code: src.slice(n.start, n.end), free: free(n) })
  for (const s of parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }).body) {
    if (s.source && s.specifiers) {
      if (s.source.value[0] === '.') for (const p of s.specifiers) from.set((p.exported ?? p.local).name, [join(dirname(path), s.source.value), (p.type === 'ImportDefaultSpecifier' ? 'default' : (p.imported ?? p.local).name)])
      continue
    }
    const d = s.declaration ?? s
    if (d.type === 'VariableDeclaration') for (const v of d.declarations) for (const name of bound(v.id)) put(name, v.init ?? v)
    else if (d.id) put(d.id.name, d)
    if (s.type === 'ExportDefaultDeclaration') put('default', d)
  }
  return f
}
/** Each declaration `names` of the file `path` reach, themselves among them, `visit(code, name, file)` once each;
 *  a name of a file `stop` answers for is not read, `visit(null, name, file)`. */
export function reach(path, names, visit, stop) {
  const seen = new Set()
  const go = (path, name) => {
    if (seen.has(path + ' ' + name)) return
    seen.add(path + ' ' + name)
    if (stop(path)) { visit(null, name, path); return }
    const f = file(path), d = f.own.get(name), to = d ? null : f.from.get(name)
    if (to) { go(...to); return }
    if (!d) return
    visit(d.code, name, path)
    for (const n of d.free) if (f.own.has(n) || f.from.has(n)) go(path, n)
  }
  for (const n of names) go(path, n)
}
/** The free names of the list entry `['<id>', runner]` in the file `path`, or null where none stands. */
export function runnerOf(path, id) {
  const { src } = file(path), at = src.indexOf(`['${id}', `)
  if (at < 0) return null
  let end = at, depth = 0
  do { const c = src[end++]; if (c === '[' || c === '(' || c === '{') depth++; else if (c === ']' || c === ')' || c === '}') depth-- } while (depth)
  return free(parse(`(${src.slice(at, end)})`, { ecmaVersion: 'latest', sourceType: 'module' }))
}
