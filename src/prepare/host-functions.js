/**
 * The host's functions and numbers a program imports (`imports: { env: { log } }`).
 *
 * A number is the literal it is. A function is a function of the program that takes any
 * arguments and hands them to the host as a list, `(...r) => env.log(...r)`: held as a value
 * (`xs.forEach(log)`), called with a spread, bound, exported, it is one like any other. A call
 * that writes its arguments out goes to the host itself, through an import of as many
 * parameters: one host function links under any number of signatures, so each call passes what
 * it says and the host hears no argument the source does not name (`arguments.length`, a rest
 * parameter, a default).
 *
 * A name in the program: `log/env` is the function, `log/env/2` its import of two parameters,
 * `log/env/n` the import that takes a list, `"...log"` to the host (interop.js reads the list
 * back as arguments). No source name holds a slash.
 *
 * A specification that states its parameters (`{ params: 2 }`) is a host with a fixed
 * signature: every call passes that many, the missing ones undefined.
 *
 * `import * as h from 'env'` names every one of the module's own members (hostNames).
 *
 * @module prepare/host-functions
 */
import { VAL } from '../reps.js'
import { ctx } from '../ctx.js'
import { T, walkAst } from '../ast.js'
import { quietImport } from '../evaluation-effects.js'
import { createFunction, frameRoots, keyName } from '../function.js'
import { includeForArrayLiteral } from '../autoload.js'
import { freshPrepareId } from './state.js'

// The kind a specification says its function answers (`returns: 'number'`), by the canonical name.
const RESULTS = { number: VAL.NUMBER, f64: VAL.NUMBER, string: VAL.STRING, bigint: VAL.BIGINT }
const resultOf = (spec) => typeof spec === 'object' ? RESULTS[spec.returns ?? spec.return ?? spec.result] ?? null : null

const LIST = 'n'
// The import of `key` that takes `width` values, or one list of them (LIST): made once.
// Every value crosses as the i64 of its bits: an engine may rewrite the payload of a NaN
// it passes as an f64 (env.print and the __ext_ functions the same).
const importOf = (key, width) => {
  const { mod, name, spec } = ctx.module.hostFns.get(key), fn = `${key}/${width}`
  if (!ctx.module.imports.some(i => i[3]?.[1] === `$${fn}`)) {
    const list = width === LIST
    ctx.module.imports.push(['import', `"${mod}"`, `"${list ? '...' : ''}${name}"`,
      ['func', `$${fn}`, ...Array(list ? 1 : width).fill(['param', 'i64']), ['result', 'i64']]])
    const kind = resultOf(spec)
    if (kind) ctx.module.hostImportValTypes.set(fn, kind)
    // (the clock or the seed under its own name, `imports: { performance: { now } }`)
    if (!width && quietImport(fn)) ctx.module.keepsNothing.add(`$${fn}`)
  }
  return fn
}

/** `alias` is `name` of the host's module `mod` in the module being prepared: the program's name for it. */
export const addHostImport = (mod, name, alias, spec) => {
  if (typeof spec === 'number') {
    if (!ctx.scope.hostConsts) ctx.scope.hostConsts = Object.create(null)  // name-keyed: prototype-less (see derive)
    ctx.scope.hostConsts[alias] = spec
    return null
  }
  const fns = ctx.module.hostFns
  let key = `${name.startsWith('__') ? T : ''}${keyName(name)}/${keyName(mod).replaceAll('.', '_')}`
  while (fns.has(key) && (fns.get(key).mod !== mod || fns.get(key).name !== name)) key += '_'
  if (!fns.has(key)) {
    fns.set(key, { mod, name, spec })
    const width = spec?.params, id = freshPrepareId()
    const names = width == null ? [`${T}h${id}`] : Array.from({ length: width }, (_, i) => `${T}h${id}_${i}`)
    const params = names.map(n => width == null ? { name: n, type: 'f64', rest: true } : { name: n, type: 'f64' })
    ctx.funcs.list.push(createFunction(key, ['()', `${key}/${width ?? LIST}`, names.length > 1 ? [',', ...names] : names[0] ?? null],
      { params, results: ['f64'] }, false, null, width == null ? names[0] : null))
    ctx.funcs.names.add(key)
    ctx.funcs.list[ctx.funcs.list.length - 1]._modulePrefix = 'host'   // no bundled module's: none puts its prefix to it
  }
  if (alias != null) ctx.scope.chain[alias] = key
  return key
}

// (an object that specifies a function, not one the module merely holds)
const specifies = (spec) => spec != null && typeof spec === 'object' && ['fn', 'params', 'returns', 'return', 'result'].some(k => spec[k] !== undefined)
/** The names a host module's members go by, a global object's among them (`{ math: Math }`), its getters left unread. */
export const hostNames = (mod) => {
  const members = ctx.module.hostImports[mod], names = []
  for (const name of Object.getOwnPropertyNames(members)) {
    const spec = Object.getOwnPropertyDescriptor(members, name).value
    if (typeof spec === 'number' || typeof spec === 'function' || specifies(spec)) names.push(name)
  }
  return names
}

/** The host module `mod` as a namespace: what each member reads as, its number or its function. Kept
 *  beside the bundled modules' own, whose namespaces read as values the same way (module-eval.js). */
export const hostNamespace = (mod) => {
  const records = ctx.module.resolvedModules, spec = `${T}${mod}`
  if (!records.has(spec)) {
    const taken = ctx.module.prefixes ??= new Set()
    let prefix = `host_${mod.replace(/[^a-zA-Z0-9]/g, '_')}`
    while (taken.has(prefix)) prefix += '_'
    taken.add(prefix)
    records.set(spec, { prefix, spec, init: null, exports: new Map(hostNames(mod).map(name => {
      const member = ctx.module.hostImports[mod][name]
      return [name, typeof member === 'number' ? [, member] : addHostImport(mod, name, null, member)]
    })) })
  }
  return records.get(spec).exports
}

/** What a call of the host's function `key` with `args` calls: its import of that many, or the function itself for a spread. */
export const hostCallee = (key, args) => args.some(a => Array.isArray(a) && a[0] === '...') ? key
  : importOf(key, Math.max(ctx.module.hostFns.get(key).spec?.params ?? 0, args.length))

/** The `name` or the `length` of the host's function `key`, or null for another member or no host function. */
export const hostMeta = (key, member) => {
  const spec = (member === 'name' || member === 'length') && ctx.module.hostFns.get(key)?.spec
  if (!spec) return null
  const fn = typeof spec === 'function' ? spec : spec.fn
  return member === 'length' ? spec.params ?? fn?.length ?? 0 : fn?.name ?? ctx.module.hostFns.get(key).name
}

/** Once every module is prepared: the functions the program holds, with their imports. The rest are none of its functions. */
export const settleHostFunctions = (ast) => {
  const fns = ctx.module.hostFns
  if (!fns.size) return
  const held = new Set()
  const seek = (n) => {
    if (typeof n === 'string') { if (fns.has(n)) held.add(n) }
    else if (Array.isArray(n)) walkAst(n, { enter: (m) => { for (let i = 1; i < m.length; i++) if (typeof m[i] === 'string' && fns.has(m[i])) held.add(m[i]) } })
  }
  for (const name in ctx.funcs.exports) seek(ctx.funcs.exports[name])
  for (const root of [ast, ...ctx.module.moduleInits ?? [], ...ctx.funcs.list.flatMap(frameRoots)]) seek(root)
  ctx.funcs.list = ctx.funcs.list.filter(f => !fns.has(f.name) || held.has(f.name))
  for (const [key, { spec }] of fns) {
    if (held.has(key)) { importOf(key, spec?.params ?? LIST); includeForArrayLiteral() }
    else ctx.funcs.names.delete(key)
  }
}
