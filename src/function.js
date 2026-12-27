import { T } from './ast.js'
import { asciiPart, isSpace } from './unicode.js'

/** A loop of the module's own statements stands in a function of its own, called once, where the loop stood
 *  (prepare/module-code.js), and what it does the start does: its name tells it, a record's as a WAT node's. */
export const START_LOOP = `${T}loop`
export const isStartLoop = (name) => name.includes(START_LOOP)

/** A container read off an object of the host's is a copy. One a local holds for the store that follows
 *  (prepare/conditionals.js) is written back to the object by that store: the local's name tells it. */
export const HOST_FIELD = `${T}host`
export const isHostField = (name) => name.includes(HOST_FIELD)

/** What a chain read a method as, held for the test and the call that follow it (prepare/conditionals.js): the one
 *  value a `.call` of it calls, whatever members the value has. */
export const HELD_METHOD = `${T}held`
export const isHeldMethod = (name) => typeof name === 'string' && name.includes(HELD_METHOD)

/** A property's key as part of its function's name, one key to a name: what no identifier holds (a space, a quote,
 *  a bracket, which end a name in WAT text) is written by its code. */
export const keyName = (key) => {
  let out = ''
  for (let i = 0; i < key.length; i++) { const c = key.charCodeAt(i); out += asciiPart(c) || c > 127 && !isSpace(c) ? key[i] : `${T}${c < 16 ? '0' : ''}${c.toString(16)}` }
  return out
}

/** The name of a function the compiler makes a module's from one written elsewhere: its own name, a mark, a number.
 *  A name that begins with two underscores is the runtime's (`$__alloc`: what reads a call by its callee's name takes
 *  it for a helper), so one of the program's stands behind the mark. */
export const liftedName = (name, id) => `${name.startsWith('__') ? T : ''}${keyName(name)}${T}lf${id}`

/** The host's function an import calls, by the name the source imports (`log/env/2` is `log`: prepare/host-functions.js). */
export const hostName = (name) => name.slice(name.startsWith(T) ? T.length : 0).split('/')[0]

// Prepared, synthesized and specialized functions share one record layout.
// Late result facts start empty; variants inherit them from their source.
// `loc` is the body's source position when the record is made: a pass that
// rebuilds the body keeps the function placed (compile/func-entry.js enterFunc).
export function createFunction(name, body, sig, exported = false, defaults = null, rest = null) {
  return {
    name, body, sig, exported, defaults, rest, loc: Array.isArray(body) ? body.loc ?? null : null,
    start: isStartLoop(name),
    valResult: null, valResultMayBeUndefined: false,
    arrayElemSchema: null, arrayElemSchemaSet: null,
    // the function a copy for the facts a group of its sites proves was made from (narrow/specialize.js)
    factsOf: null,
  }
}

/** The nodes a function runs, in evaluation order: its parameter defaults,
 *  then its body. A scan of what a function reads, writes, captures or calls
 *  walks all of them (a closure record carries the same two fields). */
export const frameRoots = (fn) => fn.defaults ? [...Object.values(fn.defaults), fn.body] : [fn.body]

/** The same nodes as one statement list, for a scan that takes a single node
 *  (the body itself where there is no default). */
export const frameNode = (fn) => { const roots = frameRoots(fn); return roots.length > 1 ? [';', ...roots] : fn.body }

/** Function.length counts parameters before the first default or rest parameter. */
export const functionLength = (params, defaults, rest) => {
  let n = 0
  for (const p of params) {
    const name = typeof p === 'string' ? p : p.name
    if (name === rest || defaults && Object.hasOwn(defaults, name)) break
    n++
  }
  return n
}
