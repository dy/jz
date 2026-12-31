// What the compiler's own source must hold to be compiled by jz, asked in the fast suite: the build of dist/jz.wasm, where
// it would show, is not run there. The files are the ones the build compiles (resolveModuleGraph), so the list follows
// the imports of scripts/self.js.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { join } from 'node:path'
import { parse } from '../src/parse.js'
import { resolveModuleGraph } from '../src/resolve.js'
import { resolveSelfCompileBuild } from '../scripts/build-profile.mjs'

const ROOT = join(import.meta.dirname, '..')
const SELF = join(ROOT, 'scripts/self.js')
const sources = () => {
  const g = resolveModuleGraph(SELF, { resolveNode: true })
  return [['scripts/self.js', g.code], ...Object.entries(g.modules).map(([path, src]) => [path.replace(ROOT + '/', ''), src])]
}

test('self-compile-source: the parser reads every module of the compiler', () => {
  const refused = [], all = sources()
  for (const [path, src] of all) { try { parse(src, 'module') } catch (e) { refused.push(`${path}: ${e.message}`) } }
  is(refused, [], `${all.length} modules`)
})

// A bare `globalThis` READ in compiler source compiles to an env.globalThis
// import in the self-compile build — the module then fails to INSTANTIATE
// (LinkError) in import-free hosts, and the failure is silent in the fast
// suite (the bench self-compile row just vanishes). Debug hooks must use the
// house pattern `typeof process !== 'undefined' && process.env.X` — prep
// folds the typeof dead, no import. (String/comment mentions are fine; this
// scans PARSED source for a `globalThis` member-access base.)
test('self-compile-source: build profile bakes debug invariants to a literal in both modes', () => {
  const debugSource = (profile) => profile.graph.modules[Object.keys(profile.graph.modules).find(p => p.endsWith('/src/debug.js'))]
  const prod = resolveSelfCompileBuild()
  const debug = resolveSelfCompileBuild({ debugInvariants: true })
  const prodGraph = [prod.graph.code, ...Object.values(prod.graph.modules)].join('\n')
  const debugGraph = [debug.graph.code, ...Object.values(debug.graph.modules)].join('\n')
  ok(prod.defines.DBG_INVARIANTS === false && debugSource(prod).includes('export const DBG_INVARIANTS = false'),
    'production self-compile graph bakes false so debug-only branches can be stripped')
  ok((prodGraph.match(/\bDBG_INVARIANTS\b/g) || []).length === 1,
    'production graph specializes every use; only debug.js\'s exported declaration remains')
  ok(debug.defines.DBG_INVARIANTS === true && debugSource(debug).includes('export const DBG_INVARIANTS = true'),
    'debug self-compile graph bakes true explicitly')
  ok((debugGraph.match(/\bDBG_INVARIANTS\b/g) || []).length > 20,
    'debug graph retains invariant call sites and helper bodies')
  ok(prod.optimize.arrayMinCap === 2 && prod.optimize.arrayLiteralMinCap === 2 &&
      prod.optimize.hashSmallInitCap === 2 && prod.optimize.collectionInitCap === 2,
    'compiler artifact uses compact collection floors independent of user-program optimize profiles')
})

test('self-compile-source: no bare globalThis reads (env.globalThis import would break instantiation)', () => {
  const offenders = [], own = sources().filter(([path]) => !path.includes('node_modules'))
  const scan = (n, path) => {
    if (!Array.isArray(n)) return
    if ((n[0] === '.' || n[0] === '?.' || n[0] === '[]') && n[1] === 'globalThis')
      offenders.push(`${path}: globalThis.${typeof n[2] === 'string' ? n[2] : '…'}`)
    for (let i = 1; i < n.length; i++) scan(n[i], path)
  }
  for (const [path, src] of own) scan(parse(src, 'module'), path)
  ok(offenders.length === 0,
    offenders.length
      ? `bare globalThis read(s) in self-compile source — each becomes an env.globalThis import:\n  ${offenders.join('\n  ')}\n  use \`typeof process !== 'undefined' && process.env.X\` instead`
      : `clean across ${own.length} self-compile kernel files`)
})
