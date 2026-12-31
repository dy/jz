/**
 * What a builtin constructor held as a value has of its own in the open model (open-model.js, src/std/open.js).
 *
 *   const T = small ? Uint8Array : Float32Array                a function of the program's stands for each;
 *   T.from(xs)                                                 `from` is a member it is given
 *   class V extends Uint8Array {}   new V(8).slice(2)          a method of the builtin's prototype, whose array
 *                                                              V makes (ECMA-262 23.2.4.1 TypedArraySpeciesCreate)
 *
 * A member is given where some module holds the builtin and some module reads one of the name off a value: the later of
 * the two gives it, by the builtin's name (`__o_given`), so a program that asks for none holds none.
 *
 * @module jzify/open-builtins
 */
import { ERR_CLASS_NAMES } from '../err-codes.js'
import { TYPED_CTORS } from '../src/std/typed.js'

const str = (s) => [null, s]
const call = (fn, ...args) => ['()', fn, args.length === 0 ? null : args.length === 1 ? args[0] : [',', ...args]]
const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
const fn = (count, body) => ['=>', count === 0 ? null : ['()', count === 1 ? 'a' : [',', ...names.slice(0, count)]], body]

// How many arguments each static function jz has takes; VALUE, a constant; EACH, one of any number, joined.
const VALUE = -1, EACH = -2
const counted = (n, list) => Object.fromEntries(list.split(' ').map(m => [m, n]))
export const STATICS = {
  Object: { ...counted(1, 'keys values entries freeze isFrozen isSealed isExtensible fromEntries'),
    ...counted(2, 'is hasOwn groupBy getOwnPropertyDescriptor'), defineProperty: 3, assign: 4 },
  Array: { isArray: 1 },
  Number: { ...counted(1, 'isInteger isSafeInteger isFinite isNaN parseFloat'), parseInt: 2,
    ...counted(VALUE, 'EPSILON MAX_SAFE_INTEGER MIN_SAFE_INTEGER MAX_VALUE MIN_VALUE POSITIVE_INFINITY NEGATIVE_INFINITY NaN') },
  String: counted(EACH, 'fromCharCode fromCodePoint'),
  Date: { now: 0, parse: 1, UTC: 7 },
  Promise: { ...counted(1, 'resolve reject all allSettled race any'), withResolvers: 0 },
  Symbol: { for: 1 },
  BigInt: counted(2, 'asIntN asUintN'),
  ArrayBuffer: { isView: 1 },
  Map: { groupBy: 2 },
}
export const isArrays = (name) => name === 'Array' || TYPED_CTORS.has(name)
// The methods of an array's prototype that make another by its class: LENGTH, for as many elements; EMPTY, for none
// (ECMA-262 23.1.3 ArraySpeciesCreate); VIEW, over the same buffer.
const LENGTH = 0, EMPTY = 1, VIEW = 2
const SPECIES = { Array: { map: LENGTH, slice: LENGTH, splice: LENGTH, filter: EMPTY, concat: EMPTY, flat: EMPTY, flatMap: EMPTY },
  typed: { map: LENGTH, slice: LENGTH, filter: LENGTH, subarray: VIEW } }

/** The static member `m` of the builtin `name` as a value, or null where it has none. */
const staticOf = (name, m) => {
  const member = ['.', name, m], takes = STATICS[name]?.[m]
  if (isArrays(name)) {
    // (made by the constructor it is called on: a class's of its own, by inheritance)
    if (m === 'from') return ['function', '', [',', 'a', 'b', 'c'], ['return', call('__o_filled', 'this', call(member, 'a', 'b', 'c'))]]
    if (m === 'of') return ['function', '', ['()', ['...', 'a']], ['return', call('__o_filled', 'this', name === 'Array' ? 'a' : call(['.', name, 'from'], 'a'))]]
    if (m === 'BYTES_PER_ELEMENT' && name !== 'Array') return member
  }
  if (takes === undefined || !Object.hasOwn(STATICS[name], m)) return null
  if (takes === VALUE) return member
  if (takes === EACH) return ['=>', ['()', ['...', 'a']], call(['.', call(['.', 'a', 'map'], fn(1, call(member, 'a'))), 'join'], str(''))]
  if (m === 'UTC') return fn(takes, call(member, 'a', ...[0, 1, 0, 0, 0, 0].map((v, i) => ['??', names[i + 1], [null, v]])))
  return fn(takes, call(member, ...names.slice(0, takes)))
}

/** What the modules of a program hold and ask, over all of them; `mixed`: a class's base may be any builtin held (`(B) => class extends B`);
 *  `linked`: those whose prototype it reads, for an object to inherit from. */
export const openBuiltins = () => ({ held: new Set(), derived: new Set(), linked: new Set(), mixed: false, asked: new Set(), given: new Set() })

/**
 * The statements that give the builtins held what is asked of them, where nothing has yet.
 * @param {ReturnType<typeof openBuiltins>} state
 * @param {(name: string, m: string) => string | undefined} served  the function of `jz:open` that stands for a static member
 * @param {(name: string, m: string) => any} borrowed  a method of a builtin's prototype as a value
 * @param {(m: string) => void} stores  a member of the name may be an object's own
 */
export const givenMembers = ({ held, derived, linked, mixed, asked, given }, served, borrowed, stores) => {
  const out = []
  const give = (name, m, value, inherited) => {
    const key = `${name} ${m} ${inherited}`
    if (value == null || given.has(key)) return
    given.add(key)
    stores(m)
    out.push(call('__o_given', str(name), str(m), value, [null, inherited]))
  }
  for (const name of new Set([...held, ...derived])) for (const m of asked) give(name, m, served(name, m) ?? staticOf(name, m), 0)
  for (const name of mixed ? new Set([...held, ...derived]) : derived) if (isArrays(name)) for (const [m, how] of Object.entries(name === 'Array' ? SPECIES.Array : SPECIES.typed))
    if (asked.has(m)) give(name, m, call('__o_species', borrowed(name, m), [null, how]), 1)
  // (what a class makes is an Error, whose text the runtime gives: an object that only inherits from one finds it on the prototype)
  if (ERR_CLASS_NAMES.some(name => held.has(name) || linked.has(name))) give('Error', 'toString', '__o_error_text', 1)
  return out
}
