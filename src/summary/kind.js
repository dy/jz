/** The summary's kind lattice and pure scalar transfer rules. No solver state. */
import { COMPARE_OPS } from '../ast.js'
import { VAL } from '../reps.js'
import { FRESH_TYPED_RESULT_METHODS, RECEIVER_TYPED_RESULT_METHODS } from '../typed-provenance.js'
import { encodeTypedElemAux, TYPED_ELEM_BIGINT_FLAG, TYPED_ELEM_VIEW_FLAG, TYPED_ELEM_ANY_VIEW_FLAG, DATA_VIEW_AUX, DATA_VIEW_FLAG, TYPED_ELEM_F16_FLAG, TYPED_ELEM_CLAMPED_FLAG, TYPED_ELEM_CODE, TYPED_ELEM_BYTES } from '../../layout.js'

export const K = {
  NONE: 0, NUMBER: 1, STRING: 2, BOOL: 3, BIGINT: 4, NULLISH: 5, TYPED: 6, ARRAY: 7,
  OBJECT: 8, CLOSURE: 9, MAP: 10, SET: 11, DATE: 12, REGEX: 13, HASH: 14, BUFFER: 15, ABSENT: 16, ANY: 17,
}
// A kind packs its tag set above its parameter. The parameter is UNKNOWN
// unless the set names one tag besides the nullish pair.
const PARAM_BITS = 16
export const UNKNOWN = (1 << PARAM_BITS) - 1
// Private summary aux: several numeric constructors, never a storage width.
const TYPED_NUMBER = UNKNOWN - 1
// Private summary aux: a Float32Array or a Float64Array, owned or a view (a
// sample buffer of either width). Its element and flag bits are TYPED_NUMBER's,
// so a reader of those bits takes it for one; typedCtorsOf names the two.
export const TYPED_FLOAT = TYPED_NUMBER & ~0x200
const several = aux => aux === TYPED_NUMBER || aux === TYPED_FLOAT
// Private too, where the program has a class over a typed array (jzify/classes.js): the number of the class a view is
// an instance of, NO_CLASS for a view of none (an array that owns its elements is none's either), 0 where it is not known.
const CLASS_SHIFT = 10, CLASS_BITS = 31 << CLASS_SHIFT, NO_CLASS = 31
export const typedAux = k => { const aux = paramOf(k); return several(aux) ? UNKNOWN : aux === UNKNOWN ? aux : aux & ~CLASS_BITS }
/** `aux`, a view's, with the class of number `id` (0 for none, null where it is not known). */
export const ofClass = (aux, id) => aux | (id === 0 ? NO_CLASS : id > 0 && id < NO_CLASS ? id : 0) << CLASS_SHIFT
const classOf = aux => several(aux) || aux === UNKNOWN ? 0 : aux & VIEW_BITS ? (aux & CLASS_BITS) >> CLASS_SHIFT : NO_CLASS
const numberAux = aux => several(aux) || aux !== UNKNOWN && !(aux & (TYPED_ELEM_BIGINT_FLAG | DATA_VIEW_FLAG))
const floatAux = aux => aux === TYPED_FLOAT || numberAux(aux) && !several(aux) && !(aux & (TYPED_ELEM_F16_FLAG | TYPED_ELEM_CLAMPED_FLAG)) &&
  ((aux & 7) === TYPED_ELEM_CODE.Float32Array || (aux & 7) === TYPED_ELEM_CODE.Float64Array)
/** Whether each value of kind `k`, a missing one aside, is a typed array, and whether each is a DataView, which shares the
 *  tag. (Beside other kinds the parameter is another's: a dictionary's cell.) */
export const isTypedArray = k => tagOf(k) === K.TYPED && (several(paramOf(k)) || paramOf(k) !== UNKNOWN && !(paramOf(k) & DATA_VIEW_FLAG))
export const isDataView = k => tagOf(k) === K.TYPED && paramOf(k) === DATA_VIEW_AUX
/** The typed array constructors a TYPED kind's values may be of, or null where they are unknown. */
export const typedCtorsOf = k => paramOf(k) === TYPED_FLOAT ? ['Float32Array', 'Float64Array'] : null
export const bitOf = tag => 1 << (PARAM_BITS + tag - 1)
export const TAGS = ~UNKNOWN, NULL_BITS = bitOf(K.NULLISH) | bitOf(K.ABSENT)
const TAGS_NOT_NULL = TAGS & ~NULL_BITS
// The tags whose kind carries a parameter (an element kind, a cell, a shape,
// a closure): a kind left with none of them keeps none.
const PARAM_TAGS = bitOf(K.TYPED) | bitOf(K.ARRAY) | bitOf(K.OBJECT) | bitOf(K.CLOSURE) | bitOf(K.MAP) | bitOf(K.SET) | bitOf(K.HASH)
/** A primitive beside an array (a parser's token or node, STRING|ARRAY): the
 *  array's cell survives the join (summary `merge`), the kind's one parameter. */
export const PRIMITIVE_BITS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT)
export const primArray = k => (k & bitOf(K.ARRAY)) !== 0 && (k & UNKNOWN) !== UNKNOWN && (k & TAGS_NOT_NULL & PRIMITIVE_BITS) !== 0 &&
  (k & TAGS_NOT_NULL & ~(PRIMITIVE_BITS | bitOf(K.ARRAY))) === 0
export const kind = (tag, param = UNKNOWN) => tag === K.NONE ? 0 : tag === K.ANY ? TAGS | UNKNOWN : bitOf(tag) | (param & UNKNOWN)
/** The one non-nullish tag, ANY for several, or the nullish/empty tag. */
export const tagOf = k => { const m = k & TAGS_NOT_NULL; return m === 0 ? (k & bitOf(K.NULLISH) ? K.NULLISH : k & bitOf(K.ABSENT) ? K.ABSENT : K.NONE) : (m & (m - 1)) !== 0 ? K.ANY : 32 - Math.clz32(m) - PARAM_BITS }
export const paramOf = k => k & UNKNOWN
/** One non-nullish tag beside presence. ANY itself does not prove a payload. */
export const isNullable = k => (k & NULL_BITS) !== 0 && (k & TAGS_NOT_NULL) !== 0 && tagOf(k) !== K.ANY
/** Whether a value of this kind names no heap storage: a number, a Boolean, null or undefined. An empty
 *  kind is no proof: the solve saw no value reach it (a function it only met as a value). */
export const holdsNoHeap = k => k != null && (k & TAGS) !== 0 && (k & TAGS & ~(bitOf(K.NUMBER) | bitOf(K.BOOL) | NULL_BITS)) === 0
/** No value at all: what the kind describes is missing wherever it is read (a position its
 *  literal left empty, an index past a fixed length, `undefined` itself). */
export const onlyMissing = k => (k & NULL_BITS) !== 0 && (k & TAGS_NOT_NULL) === 0
/** A receiver of this kind may be missing where it is used: nullable, or missing for sure. */
export const receiverMayMiss = k => isNullable(k) || onlyMissing(k)
export const tagsOf = k => k & TAGS
export const hasTag = (k, tag) => (k & bitOf(tag)) !== 0
/** The tags of a value that is no object: an Error's options of these give it no cause. */
export const NO_OPTIONS = NULL_BITS | bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT)
// These primitives contribute no keys to an object spread. Bottom proves nothing.
const EMPTY_SPREAD_TAGS = NULL_BITS | bitOf(K.NUMBER) | bitOf(K.BOOL) | bitOf(K.BIGINT)
export const emptySpreadKind = k => (k & TAGS) !== 0 && (k & TAGS & ~EMPTY_SPREAD_TAGS) === 0
export const ANY = kind(K.ANY), NUMBER = kind(K.NUMBER), STRING = kind(K.STRING), BOOL = kind(K.BOOL), BIGINT = kind(K.BIGINT), NULLISH = kind(K.NULLISH), ABSENT = kind(K.ABSENT)
// The kinds of values a property is stored on: a primitive drops the store.
export const BUILTIN_OWNERS = bitOf(K.ARRAY) | bitOf(K.TYPED) | bitOf(K.MAP) | bitOf(K.SET) | bitOf(K.REGEX) | bitOf(K.CLOSURE) | bitOf(K.DATE) | bitOf(K.BUFFER)
export const OWNERS = BUILTIN_OWNERS | bitOf(K.OBJECT) | bitOf(K.HASH)
/** The keys a table of own members (index.js `ownNames`: a name to the tags of the values a store gives it) keeps the
 *  functions under that are stored by a key only the run knows: on any value, and on an array or a dictionary whose cell
 *  the summary does not name. */
export const ANY_NAME = '\x00any', LOST_NAME = '\x00lost'
/** Whether some value of kind `k`, its cell aside, may own the member `name` by one of the program's stores. */
export const mayOwn = (names, name, k) => (((names.get(name) ?? 0) | (names.get(ANY_NAME) ?? 0)) & k & OWNERS) !== 0
export const CELL_TAGS = bitOf(K.ARRAY) | bitOf(K.HASH)
/** The same of a value of kind `k`, by its cell. `wildCells`: the arrays' and dictionaries' cells such a function is
 *  stored on; `lost`, by cell: the ones the summary no longer follows (index.js `escape`), which a kind that names no
 *  cell may stand for. */
export const mayOwnHere = (names, wildCells, lost, cell, name, k) => {
  if (((names.get(name) ?? 0) & k & OWNERS) !== 0) return true
  const wild = (names.get(ANY_NAME) ?? 0) & k & OWNERS
  if ((wild & CELL_TAGS) === 0) return wild !== 0
  if ((wild & ~CELL_TAGS) !== 0 || ((names.get(LOST_NAME) ?? 0) & wild) !== 0) return true
  if (paramOf(k) !== UNKNOWN) return wildCells.has(cell(paramOf(k)))
  for (const c of wildCells) if (lost[cell(c)] === true) return true
  return false
}
/** Whether a key of kind `k` may be the name of a member: a number, a boolean, a BigInt or a missing value spells none a program calls. */
export const mayName = k => (k & TAGS_NOT_NULL & ~(PRIMITIVE_BITS & ~bitOf(K.STRING))) !== 0
export const unknownKind = k => (k & TAGS_NOT_NULL) === TAGS_NOT_NULL
/** The kind of a name from outside the program: a Math constant (`Math.SQRT1_2`, lowered to `math.SQRT1_2`) is a number, anything else any value. */
export const outsideKind = name => /^math\.[A-Z][A-Z0-9_]*$/.test(name) ? NUMBER : ANY
export const core = k => k & ~NULL_BITS
/** The property key a value of kind `k` converts to: a primitive is itself, an object the string it becomes. */
export const keyKind = k => (k & TAGS) === TAGS || (k & TAGS_NOT_NULL & ~PRIMITIVE_BITS) === 0 ? k : k & (PRIMITIVE_BITS | NULL_BITS) | STRING
const withTag = (k, tag) => (k & TAGS_NOT_NULL) === 0 ? (k & TAGS) | bitOf(tag) | UNKNOWN : k | bitOf(tag)
export const orNull = k => withTag(k, K.NULLISH)
export const orAbsent = k => withTag(k, K.ABSENT)

const VIEW_BITS = TYPED_ELEM_VIEW_FLAG | TYPED_ELEM_ANY_VIEW_FLAG
/** Two element auxes of one kind, owned or a view: the kind, its view bit read at run time; two views of one kind,
 *  the class either is an instance of read there too. */
const anyView = (pa, pb) => {
  if (several(pa) || several(pb) || pa === UNKNOWN || pb === UNKNOWN || (pa & ~(VIEW_BITS | CLASS_BITS)) !== (pb & ~(VIEW_BITS | CLASS_BITS))) return null
  const one = (pa & VIEW_BITS) === (pb & VIEW_BITS)
  if (!one && !numberAux(pa)) return null
  const id = classOf(pa)
  return pa & ~CLASS_BITS | pb & ~CLASS_BITS | (one ? 0 : VIEW_BITS) | (id === classOf(pb) ? id : 0) << CLASS_SHIFT
}

/** Union of tag sets. A side that is no value, or a missing one, leaves the other's parameter as it is (the cell of
 *  several tags too: `primArray`, a dictionary beside primitives); typed widths may disagree while their Number
 *  domain survives. */
export function join(a, b) {
  if (a === b) return a
  const m = (a | b) & TAGS, mn = m & ~NULL_BITS
  if (mn === 0) return m === 0 ? 0 : m | UNKNOWN
  if ((a & mn) === 0) return m | paramOf(b)
  if ((b & mn) === 0) return m | paramOf(a)
  if ((mn & (mn - 1)) !== 0) return m | UNKNOWN
  const pa = paramOf(a), pb = paramOf(b)
  return m | (pa === pb ? pa : mn !== bitOf(K.TYPED) ? UNKNOWN
    : anyView(pa, pb) ?? (!numberAux(pa) || !numberAux(pb) ? UNKNOWN : floatAux(pa) && floatAux(pb) ? TYPED_FLOAT : TYPED_NUMBER))
}

export const typedElemKind = k => !isTypedArray(k) ? join(NUMBER, BIGINT)
  : numberAux(paramOf(k)) ? NUMBER : paramOf(k) & TYPED_ELEM_BIGINT_FLAG ? BIGINT : NUMBER
/** A copy keeps the element domain; only a concrete constructor carries a view bit. */
export const typedMethodKind = (name, recv) => {
  if (name === 'set') return NULLISH
  const fresh = FRESH_TYPED_RESULT_METHODS.has(name)
  if (!fresh && name !== 'subarray' && !RECEIVER_TYPED_RESULT_METHODS.has(name)) return null
  const aux = paramOf(recv)
  return kind(K.TYPED, aux === UNKNOWN || several(aux) ? aux
    : name === 'subarray' ? aux & ~(TYPED_ELEM_ANY_VIEW_FLAG | CLASS_BITS) | TYPED_ELEM_VIEW_FLAG : fresh ? aux & ~(VIEW_BITS | CLASS_BITS) : aux)
}

/** The element aux `aux` of a value a test finds of kind `by`: with the class the test names, null where none is both. */
export const refineAux = (aux, by) => {
  const id = classOf(by), was = classOf(aux)
  if ((aux & ~(VIEW_BITS | CLASS_BITS)) !== (by & ~(VIEW_BITS | CLASS_BITS)) || id !== 0 && was !== 0 && was !== id) return null
  return was === 0 ? aux | id << CLASS_SHIFT : aux
}
/** Whether a value of kind `k` is an instance of a class over the typed array `ctor` (jzify/classes.js), or of one that
 *  derives from it, `ids` their numbers: undefined where the value has to say. */
export const typedInstance = (k, ctor, ids) => {
  if (!hasTag(k, K.TYPED)) return false
  const aux = tagOf(core(k)) === K.TYPED ? paramOf(k) : UNKNOWN
  if (aux === UNKNOWN || several(aux)) return undefined
  const id = classOf(aux)
  if ((aux & ~(VIEW_BITS | CLASS_BITS)) !== encodeTypedElemAux(ctor, false) || id !== 0 && !ids.includes(id)) return false
  return id !== 0 && !isNullable(k) ? true : undefined
}
/** The numbers of `entry`, a class over a typed array of the program's `classes`, and of those that derive from it. */
export const instanceIds = (classes, entry) => [...classes.values()].filter(e => { for (let c = e; c; c = c.base ? classes.get(c.base) : null) if (c === entry) return true; return false }).map(e => e.id)

const VAL_OF = [null, VAL.NUMBER, VAL.STRING, VAL.BOOL, VAL.BIGINT, null, VAL.TYPED, VAL.ARRAY, VAL.OBJECT, VAL.CLOSURE, VAL.MAP, VAL.SET, VAL.DATE, VAL.REGEX, VAL.HASH, VAL.BUFFER, null, null]
/** The single non-nullable value kind, or null; presence is a separate query. */
export const valOf = k => isNullable(k) ? null : VAL_OF[tagOf(k)] ?? null
/** The value kind a binding holds beside its presence: the single kind, or the
 *  core of a kind that may only be absent (`const x = a[i]`), which the reps
 *  carry as `mayBeUndefined`. A nullish the program wrote is a value of its
 *  own. Boolean and BigInt payload carriers cannot also carry absence; their
 *  nullable values retain tagged identity instead of claiming a plain kind. */
export const valBesidePresence = k => valOf(k) ?? (!hasTag(k, K.NULLISH) && tagOf(core(k)) !== K.BIGINT && tagOf(core(k)) !== K.BOOL ? valOf(core(k)) : null)
/** Whether what a value of kind `k` holds, where it holds anything, is of one kind. */
export const oneKind = k => valOf(core(k)) !== null
export const kindOfVal = v => { const t = VAL_OF.indexOf(v); return v == null ? ANY : t < 0 ? ANY : kind(t) }
/** What an expression's value is: of the summary's kind `k`, or of the kind `val` the emitter knows it by (past a test, a
 *  construction); an array or a dictionary beside other kinds keeps its cell. */
export const kindBeside = (k, val) => {
  if (val == null) return k || ANY
  const known = kindOfVal(val)
  return tagOf(core(k)) === tagOf(known) ? k : (k & known & CELL_TAGS) !== 0 && paramOf(k) !== UNKNOWN ? known & ~UNKNOWN | paramOf(k) : known
}
export const valsOf = k => { const out = []; for (let t = K.NUMBER; t < K.ANY; t++) if (t !== K.NULLISH && t !== K.ABSENT && hasTag(k, t)) out.push(VAL_OF[t]); return out }

export const TYPED_CTOR = /^new\.(\w+Array)(\.view)?$/
/** What `new X(…)` makes of `count` arguments where X is a typed array's constructor, else null. Three name a view of a buffer,
 *  whose descriptor is stored in place of element bytes; two view a buffer and copy anything else: either form. */
export const typedMade = (callee, count) => {
  const m = TYPED_CTOR.exec(callee)
  if (!m) return null
  const aux = encodeTypedElemAux(m[1], !!m[2] || count >= 3)
  return kind(K.TYPED, aux == null ? UNKNOWN : !m[2] && count === 2 ? aux | VIEW_BITS : aux)
}
/** What `new DataView(…)` makes: it shares the typed arrays' tag, and its aux is one no array has. */
export const DATA_VIEW = kind(K.TYPED, DATA_VIEW_AUX)
// A typed array constructor's static builder: `Uint8Array.from(src)`.
export const TYPED_STATIC = /^((?:Int8|Uint8|Uint8Clamped|Int16|Uint16|Int32|Uint32|Float16|Float32|Float64|BigInt64|BigUint64)Array)\.from$/
/** A generic TYPED kind includes DataView; only an element aux proves length. */
const COUNT_PROPS = new Map([['length', [K.ARRAY, K.TYPED, K.STRING]], ['size', [K.MAP, K.SET]], ['byteLength', [K.TYPED, K.BUFFER]], ['byteOffset', [K.TYPED]]])
export const isCount = (prop, k) => COUNT_PROPS.get(prop)?.includes(tagOf(k)) === true &&
  (prop !== 'length' || !hasTag(k, K.TYPED) || isTypedArray(k))
// The most elements a sequence holds in a 2^32-byte memory: an array's are eight bytes each, fewer than 2^29 (module/core.js
// DENSE_MAX, the allocation's own limit, is below this); a string's length is an i32 field (abi/string.js); a typed array's are
// its width's, less the word at 0 no allocation takes and the length word before the data.
export const ARRAY_LENGTH_TOP = 0x1fffffff, STRING_LENGTH_TOP = 0x7fffffff
export const typedLengthTop = bytes => Math.floor((0x100000000 - 16) / bytes)
const SEQUENCES = bitOf(K.ARRAY) | bitOf(K.STRING) | bitOf(K.TYPED)
/** The most a read of `length` answers for a value of kind `k` (a missing one throws), or null where it may be no such
 *  count: an object's own field, a DataView's undefined. */
export const lengthTop = k => {
  const t = k & TAGS_NOT_NULL
  if (t === 0 || (t & ~SEQUENCES) !== 0) return null
  if (!hasTag(k, K.TYPED)) return hasTag(k, K.STRING) ? STRING_LENGTH_TOP : ARRAY_LENGTH_TOP
  return !isTypedArray(k) ? null
    : typedLengthTop(paramOf(k) === TYPED_FLOAT ? 4 : paramOf(k) === TYPED_NUMBER ? 1 : TYPED_ELEM_BYTES[paramOf(k) & 7])
}
// The inherited result is used only after ruling out an own method or getter.
export const OBJECT_PROTO_METHODS = new Set(['hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'toLocaleString', 'valueOf'])
// A property name a Number answers to (`String(+p) === p`): a canonical number
// starts with a digit, a minus, `I`nfinity or `N`aN, and only those convert.
export const canonicalNumeric = (p) => { const c = p.charCodeAt(0); return (c >= 48 && c <= 57 || c === 45 || c === 73 || c === 78) && String(+p) === p }
// The names a primitive's prototypes hold, Object.prototype's among them: a
// union of builtin kinds asks a primitive member only for one of these.
const OBJECT_PROTO_NAMES = ['constructor', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf']
export const PROTO_NAMES = {
  [K.STRING]: new Set([...OBJECT_PROTO_NAMES, '@@iterator', 'at', 'charAt', 'charCodeAt', 'codePointAt', 'concat', 'endsWith', 'includes', 'indexOf', 'isWellFormed',
    'lastIndexOf', 'localeCompare', 'match', 'matchAll', 'normalize', 'padEnd', 'padStart', 'repeat', 'replace', 'replaceAll', 'search', 'slice', 'split',
    'startsWith', 'substr', 'substring', 'toLocaleLowerCase', 'toLocaleUpperCase', 'toLowerCase', 'toUpperCase', 'toWellFormed', 'trim', 'trimEnd',
    'trimStart', 'trimLeft', 'trimRight', 'anchor', 'big', 'blink', 'bold', 'fixed', 'fontcolor', 'fontsize', 'italics', 'link', 'small', 'strike', 'sub', 'sup']),
  [K.NUMBER]: new Set([...OBJECT_PROTO_NAMES, 'toExponential', 'toFixed', 'toPrecision']),
  [K.BOOL]: new Set(OBJECT_PROTO_NAMES),
  [K.BIGINT]: new Set(OBJECT_PROTO_NAMES),
}
/** The names a function has of its own or inherits (ECMA-262 20.2.3, 20.2.4, 20.1.3): a read of one finds it, stored or not. */
export const FUNCTION_MEMBERS = new Set([...OBJECT_PROTO_NAMES, '__proto__', 'length', 'name', 'prototype', 'call', 'apply', 'bind', 'caller', 'arguments'])
const COLLECTION_METHODS = ['has', 'delete', 'clear', 'keys', 'values', 'entries', 'forEach']
/** Map.prototype's and Set.prototype's methods (ECMA-262 24.1.3, 24.2.4) jz has. */
export const MAP_METHODS = new Set(['set', 'get', ...COLLECTION_METHODS]), SET_METHODS = new Set(['add', ...COLLECTION_METHODS])
/** DataView.prototype's element reads and writes (ECMA-262 25.3.4). */
export const DATA_VIEW_METHODS = new Set(['Int8', 'Uint8', 'Int16', 'Uint16', 'Int32', 'Uint32', 'Float16', 'Float32', 'Float64', 'BigInt64', 'BigUint64'].flatMap(t => ['get' + t, 'set' + t]))
// The names a typed array (or a DataView, whose kind it shares) answers through
// its prototypes: %TypedArray%.prototype's, DataView.prototype's and
// Object.prototype's. Any other name is an own property of it, or undefined.
export const TYPED_MEMBERS = new Set(['at', 'copyWithin', 'entries', 'every', 'fill', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'forEach', 'includes', 'indexOf', 'join', 'keys', 'lastIndexOf', 'map', 'reduce', 'reduceRight', 'reverse', 'set', 'slice', 'some', 'sort', 'subarray', 'toLocaleString', 'toReversed', 'toSorted', 'toString', 'values', 'with',
  'buffer', 'byteLength', 'byteOffset', 'length', 'BYTES_PER_ELEMENT', 'constructor', '@@iterator', '@@toStringTag',
  ...DATA_VIEW_METHODS,
  'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'valueOf', '__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'])
// Object.prototype's accessors and legacy methods, which every primitive inherits too.
const LEGACY_PROTO_NAMES = new Set(['__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'])
/** Whether a primitive of `tag` has no property `prop`, own or inherited, so
 *  that reading it gives undefined: a name none of its prototypes holds
 *  (String.prototype, Number.prototype, Boolean.prototype or BigInt.prototype,
 *  then Object.prototype), and for a string neither its length nor an index.
 *  A symbol's name (`@@iterator`, `@@toStringTag`) never qualifies. */
export const primitiveLacks = (tag, prop) => typeof prop === 'string' && PROTO_NAMES[tag] !== undefined &&
  !PROTO_NAMES[tag].has(prop) && !LEGACY_PROTO_NAMES.has(prop) && !prop.startsWith('@@') &&
  !(tag === K.STRING && (prop === 'length' || canonicalNumeric(prop)))
export const objectProtoResult = (recv, name) => name === 'valueOf' ? recv : name === 'toString' || name === 'toLocaleString' ? STRING : BOOL

// Other literal names on an array are dictionary entries, not prototype members.
export const ARRAY_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'indexOf', 'lastIndexOf', 'includes', 'join', 'concat', 'sort', 'reverse', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'fill', 'flat', 'flatMap', 'at', 'entries', 'keys', 'values', 'copyWithin', 'toString', 'toSorted', 'toReversed', 'toSpliced', 'with'])
/** The kinds a method's receiver may be of together and still be answered kind by kind: a primitive, an array, a typed array. */
export const UNION_TAGS = [K.NUMBER, K.STRING, K.BOOL, K.BIGINT, K.ARRAY, K.TYPED]
const UNION_BITS = UNION_TAGS.reduce((m, t) => m | bitOf(t), NULL_BITS)
export const builtinUnion = k => tagOf(k) === K.ANY && (k & TAGS & ~UNION_BITS) === 0
/** Whether `name` is a method of arrays or typed arrays that a primitive of `tag` has not: a call of it throws. */
export const refusesMethod = (tag, name) => PROTO_NAMES[tag] !== undefined && !PROTO_NAMES[tag].has(name) && (ARRAY_METHODS.has(name) || TYPED_MEMBERS.has(name))
/** The part of the union `k` of tag `tag` that takes a call of `name`: NONE where there is none or the call throws,
 *  ANY where an array or a typed array beside it may own a member of any name. */
export const unionPart = (k, tag, name) => !hasTag(k, tag) || refusesMethod(tag, name) ? K.NONE
  : PROTO_NAMES[tag] === undefined ? tag === K.ARRAY && primArray(k) ? kind(tag, paramOf(k)) : kind(tag)
  : PROTO_NAMES[tag].has(name) ? kind(tag) : ANY
export const NUMBER_OPS = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', '~', '++', '--'])
// Boolean value identity is shared by summary, value typing and integer
// carriers, including the inliner's eager boolean operators. Membership
// operators stay outside integer certainty because their operands may throw.
export const CMP_OPS = new Set(['!', ...COMPARE_OPS, '__eager&&', '__eager||'])
export const BOOL_OPS = new Set([...CMP_OPS, 'in', 'instanceof', 'delete'])

const COERCION_UNKNOWN = bitOf(K.TYPED) | bitOf(K.ARRAY) | bitOf(K.OBJECT) |
  bitOf(K.CLOSURE) | bitOf(K.MAP) | bitOf(K.SET) | bitOf(K.DATE) |
  bitOf(K.REGEX) | bitOf(K.HASH) | bitOf(K.BUFFER)
const PLUS_NUMBER = bitOf(K.NUMBER) | bitOf(K.BOOL) | NULL_BITS
const plusModes = k => {
  if (tagOf(k) === K.NONE) return 0
  const tags = k & TAGS
  let modes = tags & PLUS_NUMBER ? 1 : 0
  if (tags & bitOf(K.BIGINT)) modes |= 2
  if (tags & bitOf(K.STRING)) modes |= 4
  // Object coercion may produce any primitive domain.
  if (tags & COERCION_UNKNOWN) modes |= 1 | 2 | 4
  return modes
}
/** Normal completions of +. A throwing Number/BigInt pairing adds no result. */
export const plus = (a, b) => {
  const ma = plusModes(a), mb = plusModes(b)
  if (!ma || !mb) return K.NONE
  let out = K.NONE
  if (ma & 1 && mb & 1) out = join(out, NUMBER)
  if (ma & 2 && mb & 2) out = join(out, BIGINT)
  if (ma & 4 || mb & 4) out = join(out, STRING)
  return out
}
const numericModes = k => {
  if (tagOf(k) === K.NONE) return 0
  let modes = hasTag(k, K.BIGINT) ? 2 : 0
  const nonBig = (k & TAGS) & ~bitOf(K.BIGINT)
  if (nonBig) { modes |= 1; if (nonBig & COERCION_UNKNOWN) modes |= 2 }
  return modes
}
/** Normal completions of a typed element store of `v` (the assignment's own
 *  value): a BigInt element's ToBigInt throws on a Number and on a nullish
 *  value, a Number element's ToNumber throws on a BigInt; an open element
 *  kind rejects nothing. `elem` is the receiver's element kind. */
export const typedStore = (elem, v) => {
  const rejected = elem === BIGINT ? bitOf(K.NUMBER) | NULL_BITS : elem === NUMBER ? bitOf(K.BIGINT) : 0
  return (v & TAGS & ~rejected) === 0 ? K.NONE : v & ~rejected
}
/** ToNumeric of one operand (`b` undefined) or two: only same-domain operands complete; unsigned shift excludes BigInt. */
export const arith = (op, a, b) => {
  let modes = numericModes(a)
  if (b !== undefined) { const mb = numericModes(b); modes = mb ? modes & mb : 0 }
  if (!modes) return K.NONE
  const number = (modes & 1) !== 0, bigint = (modes & 2) !== 0 && op !== '>>>' && op !== '>>>='
  return number ? (bigint ? join(NUMBER, BIGINT) : NUMBER) : bigint ? BIGINT : K.NONE
}

// Which values of a logical operator's left operand can be its result:
// truthy (1), falsy but present (2), nullish (4). A selection of 7 keeps all.
export const logicalMask = op => op === '&&' ? 6 : op === '||' ? 1 : op === '??' ? 3 : 0
export const selectKind = (k, mask) => {
  let bits = k & TAGS
  if (!(mask & 4)) bits &= ~NULL_BITS
  if (!(mask & 1)) bits &= ~COERCION_UNKNOWN
  if (!(mask & 3)) bits &= NULL_BITS
  return !bits ? K.NONE : bits & PARAM_TAGS ? bits | (k & UNKNOWN) : bits | UNKNOWN
}
