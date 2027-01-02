/**
 * A member of a class under a key only the run knows is asked for by its name.
 *
 * What a class gives its instances stands in none of them (jzify/classes.js): `o.m` is a call of the function its name
 * tells, and what the runtime finds under a key is what the object itself holds. So `o[k]`, where `o` may be an instance
 * and `k` a text, asks the key for each name the classes of `o` have before it asks the object:
 *
 *   (o, k) => { if (typeof k !== 'number') { if (k === 'm') return o.m; if (k === 'v') return o.v } return o[k] }
 *
 * Each access by name is what it is anywhere in the program: the instance's own property first, a getter run once, and
 * where the class of `o` has none of the name, what the object holds. (The object is not asked first: a class laid out as
 * closures holds a member of its base where a class deriving from it has put one of another kind over it. But what a store
 * by such a key left beside an instance hides a method of its class, and is no name the program tells.)
 *
 * A function each for a read, for a store, which only an accessor takes from the object, for `k in o`, for a call of
 * each count of arguments, which binds no method to call it, for the stores `Object.assign` makes, and for a `delete`,
 * by a name too, of an accessor the object itself holds. A call reads its callee ahead of its arguments (ECMA-262
 * 13.3.6.1): where what they do can be told from there, the callee is read, held, and called on the receiver. The key is
 * converted once, after the TypeError of a missing receiver (6.2.5.5).
 *
 * The names are those the summary admits: of the layouts the receiver has, or, where it may be anything, of each class an
 * instance of which is met by a value of unknown kind. A read by name reaches members nothing had, whose code may hold
 * such accesses and hand their functions other receivers: so the pass runs in rounds, a summary between two of them.
 *
 * A Number names no member, or one named by a number: where a later summary finds the key one, the access stands plain
 * again (`settleKeyedAccesses`), and a pass that copies a body under that test reads it so (`underNumbers`).
 *
 * @module compile/plan/keyed-members
 */
import { ACCESSOR_GET, ACCESSOR_SET, ASSIGN_OPS, CLASS_T, MUTATE_OPS, T, TYPEOF, callNode, cloneNode, isAccessorSlot, isPrivate, isSpread, rewriteChildren, sequence, siteArgs, some, walkAst } from '../../ast.js'
import { PTR, ctx, declGlobal, exprText, userName } from '../../ctx.js'
import { NUMBER_OPERATORS, primitiveKind, runsCode, runsImplicitly } from '../../evaluation-effects.js'
import { HELD_METHOD, createFunction } from '../../function.js'
import { freshId } from '../../ir.js'
import { K, canonicalNumeric, core, hasTag, instanceIds, mayName, tagOf, tagsOf, typedInstance } from '../../summary/kind.js'
import { invalidateRewrittenBody, setFuncBody } from '../analyze/body-facts.js'
import { remakeClassDispatchers } from '../emit/class-dispatch.js'
import { settleTypedClassSites, writeTypedClassSites } from '../typed-classes.js'

const isArr = Array.isArray
const RECV = `${T}o`, KEY = `${T}k`, GIVEN = `${T}v`, ARG = `${T}a`
const NULL = [null, null], HALVES = [ACCESSOR_GET, ACCESSOR_SET]
// What a name is of: an accessor; a method an instance may hold something of its own over, stored by a key of the run; a
// member of what may be no plain object, a class's over an array or a Map, a class itself.
const ACCESSOR = 1, HIDDEN = 2, BESIDE = 4
const keyed = (n) => isArr(n) && n[0] === '[]' && n.length === 3
const literal = (e) => !isArr(e) ? typeof e !== 'string' : e[0] == null || e[0] === 'str' || e[0] === 'bool'
const text = (e) => isArr(e) && e[0] === 'str'
const given = (count) => Array.from({ length: count }, (_, i) => ARG + i)
const at = (node, from) => { if (from.loc != null) node.loc = from.loc; return node }
/** An expression behind what it holds ahead. */
const behind = (held, ...rest) => sequence(['let', ...held], ...rest)

/** What each function takes, and what it does at a place: `at` the member by its name, or by the key. */
const USES = {
  get: { takes: () => [RECV, KEY], does: (at) => at, plain: ([recv, key]) => ['[]', recv, key] },
  set: { takes: () => [RECV, KEY, GIVEN], does: (at) => ['=', at, GIVEN], plain: ([recv, key, value]) => ['=', ['[]', recv, key], value] },
  in: { takes: () => [KEY, RECV], does: ([op, , key]) => ['in', op === '.' ? ['str', key] : key, RECV] },
  call: { takes: (count) => [RECV, KEY, ...given(count)], does: (at, count) => callNode(at, ...given(count)) },
  assign: { takes: (count) => [RECV, ...given(count)] },
  // (an accessor put on an object stands in the two halves of its name, which go with it)
  drop: { takes: () => [RECV, KEY], does: ([op, recv, key]) => op === '[]' ? ['delete', recv, key] : sequence(...[...HALVES, ''].map(half => ['delete', recv, ['str', key + half]])) },
}

/** The names the classes of what `recv` may hold have, each to what it is there (`ACCESSOR`, `HIDDEN`, `BESIDE`). */
const membersOf = (view, recv, use) => {
  const { transform: { classes, dynamicAccessorNames }, schema, summary } = ctx, names = new Map()
  const k = core(view.kindOfExpr(recv)), listed = view.layoutsOfKind(k)
  const slot = (key, of) => {
    if (isPrivate(key) || key.startsWith(CLASS_T)) return
    const accessor = isAccessorSlot(key), name = accessor ? key.slice(0, -ACCESSOR_GET.length) : key
    if (name !== 'constructor') names.set(name, names.get(name) | (accessor ? ACCESSOR : 0) | of)
  }
  const layout = (sid) => {
    const brand = schema.brandOf(sid), entry = brand ? classes?.get(brand) : null
    // (a class laid out as closures holds its methods in slots, which a key finds)
    if (entry && !entry.nominal) { const of = summary.keyedSchema(sid) ? HIDDEN : 0; for (const key of entry.methods.keys()) slot(key, of) }
    else if (brand) for (const key of schema.list[sid]) if (isAccessorSlot(key)) slot(key, 0)
  }
  if (use === 'drop');
  else if (listed !== null) listed.forEach(layout)
  else if (hasTag(k, K.OBJECT)) schema.list.forEach((_, sid) => { if (summary.opaqueSchema(sid)) layout(sid) })
  if (use !== 'drop' && hasTag(k, K.TYPED) && classes) for (const e of classes.values()) if (e.typed && typedInstance(k, e.typed, instanceIds(classes, e)) !== false) for (const key of e.members.keys()) slot(key, BESIDE)
  // (an accessor put on an instance, or on a class: jzify/classes.js recordAccessor)
  for (const name of dynamicAccessorNames ?? []) if (HALVES.some(half => tagOf(view.kindOfExpr(['.', recv, name + half])) !== K.NONE)) names.set(name, names.get(name) | ACCESSOR | BESIDE)
  return names
}

// The values besides its text a key of the name may be (7.1.19).
const spelt = (name) => name === 'true' ? ['bool', 1] : name === 'false' ? ['bool', 0] : name === 'null' ? NULL : name === 'undefined' ? [, undefined]
  : name !== 'NaN' && canonicalNumeric(name) ? [null, +name] : null
const asks = (key, name) => { const other = spelt(name), same = ['===', key, ['str', name]]; return other === null ? same : ['||', same, ['===', key, other]] }
const numbered = (name) => typeof spelt(name)?.[1] === 'number' && spelt(name)[0] === null
/** Whether a key of the kind `key` may be the name. */
const meets = (key, name) => mayName(key) || spelt(name) !== null && tagsOf(key) !== 0

/** `Object.assign(o, …)`, each store of a source's own keys by the function `set` (ECMA-262 20.1.2.1). */
const assignOf = (count, set) => ['{}', [';', callNode('Object.assign', RECV), ...given(count).map((from, i) => {
  const keys = `${KEY}s${i}`, at = `${T}i${i}`, key = `${KEY}${i}`
  return ['if', ['!=', from, NULL], ['{}', [';', ['const', ['=', keys, callNode('__keys_own', from)]],
    ['for', ['let', ['=', at, [null, 0]]], ['<', at, ['.', keys, 'length']], ['++', at], ['{}', [';', ['const', ['=', key, ['[]', keys, at]]],
      ['if', ['in', key, from], callNode(set, RECV, key, ['[]', from, key])]]]]]]]
}), ['return', RECV]]]

/** The body of a function that asks `names`. */
const bodyOf = ({ use, count, names, converts, set, mixed }) => {
  if (use === 'assign') return assignOf(count, set)
  const key = converts ? KEY + 'p' : KEY, { does } = USES[use]
  const own = (name) => use !== 'in' && (names.get(name) & (ACCESSOR | HIDDEN)) === HIDDEN ? [callNode('Object.hasOwn', RECV, key)] : []
  const tests = [...names.keys()].filter(name => use !== 'set' || names.get(name) & ACCESSOR)
    .map(name => [name, ['if', own(name).reduce((a, b) => ['&&', a, ['!', b]], asks(key, name)), ['return', does(['.', RECV, name], count)]]])
  // (a table asked for a key is no instance)
  const may = (test) => mixed && ![...names.values()].some(is => is & BESIDE) ? ['&&', test, ['__ptr_is', RECV, [null, PTR.OBJECT]]] : test
  const counted = tests.filter(([name]) => numbered(name)).map(([, test]) => test), rest = tests.filter(([name]) => !numbered(name)).map(([, test]) => test)
  return ['{}', [';', ...converts ? [['const', ['=', key, ['__key', KEY, ['==', RECV, NULL]]]]] : [], ...counted,
    ...rest.length ? [['if', may(['!==', ['typeof', key], [null, TYPEOF.number]]), ['{}', [';', ...rest]]]] : [], ['return', does(['[]', RECV, key], count)]]]
}

/** The function of `made` a call names, with the use and the names it asks. */
const keyedCall = (n) => isArr(n) && n[0] === '()' && typeof n[1] === 'string' ? ctx.funcs.map.get(n[1])?.sig?.keyed : undefined
/** `node` with each such read and store of an element of `names` as the plain access it makes under a key that names no
 *  member: `node` itself where it holds none. */
export const underNumbers = (node, names) => {
  const visit = (n) => {
    if (!isArr(n) || literal(n)) return n
    const keyed = keyedCall(n), args = keyed && USES[keyed.use].plain ? siteArgs(n) : null
    if (args !== null && names.includes(args[0])) return at(USES[keyed.use].plain(args.map(visit)), n)
    return rewriteChildren(n, visit)
  }
  return some(node, n => keyedCall(n) !== undefined) ? visit(node) : node
}
/** Each such access of a key the summary now finds no name of a member, plain again. Whether any was. */
export const settleKeyedAccesses = (ast) => {
  let changed = false, wrote = false, view = null
  const walk = (n) => {
    const outer = view
    if (n[0] === '=>') view = ctx.summary.at(n[1])
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c) || literal(c)) continue
      walk(c)
      const keyed = keyedCall(c), plain = keyed && USES[keyed.use].plain
      if (!plain) continue
      const args = siteArgs(c), key = view.kindOfExpr(args[1])
      if ([...keyed.names.keys()].some(name => meets(key, name))) continue
      n[i] = at(plain(args), c); wrote = changed = true
      keyed.sites.at = keyed.sites.at.filter(([, loc]) => loc !== (c.loc ?? null))
    }
    view = outer
  }
  for (const f of ctx.funcs.list) {
    if (!f.body || f.raw || f.sig?.dispatcher) continue
    const fn = ['{}', f.body]
    view = ctx.summary.at(f.sig); wrote = false
    walk(fn)
    if (fn[1] !== f.body) setFuncBody(f, fn[1])
    else if (wrote) invalidateRewrittenBody(f.body)
  }
  view = ctx.summary.at('')
  for (const root of [ast, ...(ctx.module.moduleInits ?? [])]) if (isArr(root)) walk(root)
  return changed
}

/** One round over the code the summary reached: whether the program changed. `state` holds the functions the rounds
 *  before made and the accesses of theirs that may be of a typed array's instance (compile/typed-classes.js). */
export const nameKeyedMembers = (ast, state) => {
  const { classes, accessorNames, openMembers } = ctx.transform, { summary } = ctx, { made } = state
  if (openMembers || !classes?.size && !accessorNames?.size) return false
  let changed = state.typed !== null && settleTypedClassSites(state.typed, summary)
  state.typed = null
  const byKind = new Map(), touched = new Set()
  const idOf = (view, recv, use, count) => { const k = core(view.kindOfExpr(recv)); return `${use}${count} ${view.layoutsOfKind(k)?.join() ?? tagsOf(k)}` }
  const grow = (fn, names, converts) => {
    for (const [name, is] of names) if (!fn.names.has(name) || (fn.names.get(name) | is) !== fn.names.get(name)) {
      fn.names.set(name, fn.names.get(name) | is); touched.add(fn)
      if (fn.use === 'set') refuse(name)
    }
    if (converts && !fn.converts) { fn.converts = true; touched.add(fn) }
  }
  const add = (func) => { const { funcs } = ctx; funcs.list.push(func); funcs.map.set(func.name, func); funcs.names.add(func.name) }
  /** Gives each class whose getter of the name has no setter one that throws (10.1.9.2), as a class has where the text of
   *  the program stores to the name (jzify/classes.js refusedStore). */
  const refuse = (name) => {
    for (const e of classes?.values() ?? []) {
      const members = e.typed ? e.members : e.methods
      if (!members.has(name + ACCESSOR_GET) || members.has(name + ACCESSOR_SET) || e.shared.has(name)) continue
      const said = `Cannot set property ${name} of #<${userName(e.name) ?? 'Object'}> which has only a getter`
      const func = createFunction(`${T}refused${freshId(ctx)}`, ['{}', [';', ['throw', ['()', 'TypeError', ['str', said]]]]], { params: [RECV, GIVEN].map(name => ({ name, type: 'f64' })), results: ['f64'] })
      add(func)
      members.set(name + ACCESSOR_SET, func.name)
    }
  }
  for (const fn of made) {
    const view = summary.at(fn.func.sig)
    byKind.set(idOf(view, RECV, fn.use, fn.count), fn)
    grow(fn, membersOf(view, RECV, fn.use), !primitiveKind(view, KEY))
  }

  let func = null, view = null, shared = null, wrote = false
  /** The members of `recv` that `may` be named, or null. */
  const among = (recv, use, may) => {
    const names = [...membersOf(view, recv, use)].filter(([name, is]) => (use !== 'set' || is & ACCESSOR) && may(name))
    return names.length ? new Map(names) : null
  }
  /** The members `n`, an access by a key, may name, or null. (One whose key is a text of the program is resolved by its name.) */
  const named = (n, use) => {
    if (text(n[2])) return null
    const key = view.kindOfExpr(n[2])
    return among(n[1], use, name => meets(key, name))
  }
  /** The function that asks `names` ahead of the access `n`. */
  const asking = (n, names, use, count = 0, set = null) => {
    const id = idOf(view, n[1], use, count)
    let fn = byKind.get(id)
    if (!fn) {
      const params = USES[use].takes(count).map(name => ({ name, type: 'f64' }))
      const names = new Map(), sites = { recv: RECV, at: [] }
      const func = createFunction(`${T}by_key${freshId(ctx)}`, null, { params, results: ['f64'], sites, keyed: { use, names, sites } })
      byKind.set(id, fn = { func, use, count, set, names, converts: false, mixed: tagOf(core(view.kindOfExpr(n[1]))) !== K.OBJECT })
      made.push(fn)
    }
    grow(fn, names, !primitiveKind(view, n[2]))
    fn.func.sig.sites.at.push([func?.name ?? null, n.loc ?? null, exprText(n[1])])
    wrote = changed = true
    return fn.func.name
  }
  const held = (word) => { const name = T + word + freshId(ctx); if (func === null) { declGlobal(name, 'f64'); ctx.scope.userGlobals.add(name) } return name }

  // An argument is the same evaluated ahead of a read that runs no code where it runs none and stores into no object;
  // ahead of a getter, where it reads nothing the getter could write besides.
  const still = (e) => !runsCode(view, e) && !some(e, n => n[0] === 'delete' || MUTATE_OPS.has(n[0]) && isArr(n[1]))
  const settled = (e) => typeof e === 'string' ? !shared().has(e) && (!ctx.scope.globals.has(e) || ctx.scope.consts?.has(e) === true)
    : literal(e) || e[0] === '=>' || (NUMBER_OPERATORS.has(e[0]) || e[0] === '[') && !runsImplicitly(view, e) && e.every((x, i) => i === 0 || settled(x))

  const done = new Map()
  const visit = (n) => {
    if (literal(n) || !isArr(n)) return n
    if (!done.has(n)) { done.set(n, n); done.set(n, written(n)) }
    return done.get(n)
  }
  const children = (n) => { for (let i = 1; i < n.length; i++) n[i] = visit(n[i]); return n }
  const written = (n) => {
    const op = n[0]
    if (op === '=>') return closure(n)
    if (op === '()' && n.length > 2 && keyed(n[1])) return called(n) ?? children(n)
    if (op === '()' && n[1] === 'Object.assign') return assigned(n) ?? children(n)
    if (op === 'in' && n.length === 3) return asked(n) ?? children(n)
    if (op === 'delete' && n.length === 3) return dropped(n) ?? children(n)
    if (op === 'postfix' && isArr(n[1]) && n[1][0] === '=' && keyed(n[1][1])) return stored(n[1], true) ?? children(n)
    if (ASSIGN_OPS.has(op) && keyed(n[1])) return stored(n, false) ?? kept(n)
    const names = keyed(n) ? named(n, 'get') : null
    if (names === null) return children(n)
    const f = asking(n, names, 'get')
    return at(callNode(f, visit(n[1]), visit(n[2])), n)
  }
  const closure = (n) => {
    const outer = view, id = isArr(n[2]) ? summary.closureIdOfBody(n[2]) : undefined
    if (id !== undefined && summary.unreached(id)) return n
    view = summary.at(id ?? n[1] ?? n[2])
    children(n)
    view = outer
    return n
  }
  const called = (n) => {
    const m = n[1], names = named(m, 'get'), args = siteArgs(n)
    if (names === null) return null
    if (!args.some(isSpread) && args.every([...names.values()].some(is => is & ACCESSOR) ? settled : still)) {
      const f = asking(m, names, 'call', args.length)
      return at(callNode(f, visit(m[1]), visit(m[2]), ...args.map(visit)), n)
    }
    const f = asking(m, names, 'get'), r = held('r'), q = held('q'), t = held(HELD_METHOD.slice(T.length))
    return behind([['=', r, visit(m[1])], ['=', q, visit(m[2])], ['=', t, at(callNode(f, r, q), m)]], at(callNode(['.', t, 'call'], r, ...args.map(visit)), n))
  }
  const asked = (n) => {
    const m = ['[]', n[2], n[1]], names = named(m, 'get')
    if (names === null) return null
    m.loc = n.loc
    const f = asking(m, names, 'in')
    return at(callNode(f, visit(n[1]), visit(n[2])), n)
  }
  const dropped = (n) => {
    const m = at(['[]', n[1], n[2]], n), names = text(n[2]) ? among(n[1], 'drop', name => name === n[2][1]) : named(m, 'drop')
    if (names === null) return null
    return at(callNode(asking(m, names, 'drop'), visit(n[1]), visit(n[2])), n)
  }
  const assigned = (n) => {
    const [recv, ...from] = siteArgs(n)
    if (!from.length || siteArgs(n).some(isSpread)) return null
    const m = at(['[]', recv, ['str', '']], n), names = among(recv, 'set', () => true)
    // (a source whose every key is known, none of them an accessor's, is copied as it is)
    const accessor = (key) => (names.get(key) & ACCESSOR) !== 0
    const lists = (e) => { const sid = view.spreadSidOfExpr(e); return sid == null || ctx.schema.list[sid].some(key => accessor(key) || isAccessorSlot(key) && accessor(key.slice(0, -ACCESSOR_GET.length))) }
    if (names === null || !from.some(lists)) return null
    ctx.module.include('string')
    const set = asking(m, names, 'set'), f = asking(m, names, 'assign', from.length, set)
    return at(callNode(f, visit(recv), ...from.map(visit)), n)
  }
  // The place of a store the object takes itself, whose parts may hold such accesses.
  const kept = (n) => { children(n[1]); for (let i = 2; i < n.length; i++) n[i] = visit(n[i]); return n }
  /** A store `n`; with `old`, the value of the place before it is the answer. */
  const stored = (n, old) => {
    const [op, m, value] = n, step = op === '=' && isArr(value) && (value[0] === '+1' || value[0] === '-1') && value[1] === m
    const names = named(m, 'set'), reads = step || op !== '=' ? named(m, 'get') : null
    if (names === null && reads === null) return null
    const set = names === null ? null : asking(m, names, 'set'), get = reads === null ? null : asking(m, reads, 'get')
    const store = (o, k, v) => at(set === null ? ['=', at(['[]', o, k], m), v] : callNode(set, o, k, v), n)
    const read = (o, k) => at(get === null ? ['[]', o, k] : callNode(get, o, k), m)
    if (!step && op === '=') return store(visit(m[1]), visit(m[2]), visit(value))
    const own = [], place = (e, word) => { if (literal(e) || typeof e === 'string') return e; const name = held(word); own.push(['=', name, e]); return name }
    const o = place(visit(m[1]), 'r'), k = place(visit(m[2]), 'q')
    if (old) {
      const t = held('t'), was = held('w')
      return behind([...own, ['=', t, read(o, k)], ['=', was, ['postfix', [value[0] === '+1' ? '++' : '--', t]]]], store(o, cloneNode(k), t), was)
    }
    const out = store(o, k, step ? [value[0], read(o, cloneNode(k))] : [op.slice(0, -1), read(o, cloneNode(k)), visit(value)])
    return own.length ? behind(own, out) : out
  }

  /** The names some closure of `roots` writes, found once. */
  const writtenIn = (roots) => { let names = null; return () => names ??= roots.reduce((out, root) => (walkAst(root, { enter: (n) => {
    if (n[0] === '=>') { walkAst(n, { enter: (m) => { if (MUTATE_OPS.has(m[0]) && typeof m[1] === 'string') out.add(m[1]) } }); return false }
  } }), out), new Set()) }
  const own = new Set(made.map(fn => fn.func))
  for (const f of ctx.funcs.list.slice()) {
    if (!f.body || f.raw || f.sig?.dispatcher || f.sig?.std || own.has(f) || summary.unreached(f.name)) continue
    func = f; view = summary.at(f.sig); shared = writtenIn([f.body]); wrote = false
    if (f.defaults) for (const p of Object.keys(f.defaults)) f.defaults[p] = visit(f.defaults[p])
    const body = visit(f.body)
    if (body !== f.body) setFuncBody(f, body)
    else if (wrote) invalidateRewrittenBody(f.body)
  }
  func = null; view = summary.at('')
  for (const root of [ast, ...(ctx.module.moduleInits ?? [])]) if (isArr(root) && !root.std) { shared = writtenIn([root]); children(root) }
  if (!touched.size) return changed
  const funcsOf = []
  for (const fn of touched) {
    if (fn.func.body === null) add(fn.func)
    setFuncBody(fn.func, bodyOf(fn))
    funcsOf.push(fn.func)
  }
  state.typed = writeTypedClassSites(ast, funcsOf)
  ctx.transform.memberUses = null
  remakeClassDispatchers()
  return true
}
