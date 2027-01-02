/**
 * Members of a class over a typed array (`class V extends Float32Array`, jzify/classes.js).
 *
 * An instance is a typed array to every reader of its kind and its elements; only its members are its class's.
 * So the question a member's name asks, whether this receiver is an instance, is written where the name stands,
 * ahead of the first summary:
 *
 *   x.m(a)      →   x instanceof V ? V⟨m⟩(x, a) : x.m(a)
 *
 * and past it the access is the builtin's, to every pass that reads a method by its name. The summary decides the
 * test wherever the receiver's kind does (a string, an array, a typed array of another element or one that owns its
 * elements): there the access goes back to the node the program wrote. A receiver that is more than a name is held in
 * a local, and so are the arguments where one makes a function or holds such an access itself, each in its turn. An
 * assignment answers the value it stores, not its setter's, and one that reads first (`x.m += v`, `x.m++`) is the read,
 * then the store.
 *
 * In a member's own body `this` is an instance: a member no deriving class declares anew is called with no test.
 *
 * @module compile/typed-classes
 */
import { ACCESSOR_GET, ACCESSOR_SET, BIND, BUILTIN_MEMBER, COMPOUND_OPS, MUTATE_OPS, T, callNode, cloneNode, commaList, isAccessorSlot, isBlockBody, isBrand, sequence, some } from '../ast.js'
import { ctx } from '../ctx.js'
import { freshId } from '../ir.js'
import { NODE_BUFFER } from '../std/index.js'

const CTOR_OF = '__ctor'
const isArr = Array.isArray
/** The classes over a typed array, the most derived first. */
const typedClasses = () => {
  const all = ctx.transform.classes, depth = (e) => { let d = 0; for (let c = e; c.base; c = all.get(c.base)) d++; return d }
  return all ? [...all.values()].filter(e => e.typed).sort((a, b) => depth(b) - depth(a)) : []
}

const isLit = (e) => !isArr(e) ? typeof e !== 'string' : e[0] == null || e[0] === 'str' || e[0] === 'bool' || e[0] === 'nan'
// A receiver its form alone says is no instance.
const FORMS = new Set(['`', '[', '{}', '=>', 'typeof', '//'])
const callOf = (fn, list) => callNode(fn, ...list)
/** The member `n` names, `null` for none: `x.m`, or `x['m']`. */
const memberOf = (n) => !isArr(n) ? null : n[0] === '.' && typeof n[2] === 'string' ? n[2]
  : n[0] === '[]' && isArr(n[2]) && (n[2][0] === 'str' || n[2][0] == null) && typeof n[2][1] === 'string' ? n[2][1] : null

/** Writes the test ahead of each access that may be of an instance's member, in the whole program or in `funcs` alone.
 *  Answers the accesses written, each the node, its tests and what stood there, for `settleTypedClassSites`; null where
 *  the program has no such class. */
export function writeTypedClassSites(ast, funcs = null) {
  const classes = typedClasses()
  const roots = [ast, ...(ctx.module.moduleInits ?? []), ...ctx.funcs.list.flatMap(f => f.raw ? [] : [...Object.values(f.defaults ?? {}), f.body])]
  let made = 0
  const temp = () => { made++; return `${T}tc${freshId(ctx)}` }
  // (a body that is an expression declares nothing: one given a local is a block)
  const bodied = (body, visit) => { const at = made; visit(); return made > at && !isBlockBody(body) ? ['{}', [';', ['return', body]]] : body }
  const sites = [], names = new Set(), stored = new Set()
  for (const e of classes) for (const m of e.members.keys()) { names.add(m); if (isAccessorSlot(m)) names.add(m.slice(0, -ACCESSOR_GET.length)) }
  // a name some access stores under: the instance's own property of it is ahead of its class's method, or its prototype's data
  if (classes.length) for (const r of roots) some(r, n => { const m = MUTATE_OPS.has(n[0]) ? memberOf(n[1]) : null; if (m !== null && classes.some(e => e.members.has(m) || e.shared.has(m))) stored.add(m); return false }, { skipArrow: false })

  const setters = new Set([...names].filter(m => classes.some(e => e.members.has(m + ACCESSOR_SET) || e.members.has(m + ACCESSOR_GET))))

  /** The class's answer to an access of `name`: `use` 'call', 'read' or 'write'. Null where it has none. */
  const answer = (e, name, use, r, list) => {
    const get = e.members.get(name + ACCESSOR_GET), set = e.members.get(name + ACCESSOR_SET), fn = e.members.get(name)
    if (use === 'write') return set ? sequence(callOf(set, [r, ...list]), ...list) : null
    const held = get ? callOf(get, [r]) : fn ? callOf(fn + BIND, [r]) : null
    return use === 'read' ? held : fn ? callOf(fn, [r, ...list]) : get ? callOf(['.', held, 'call'], [r, ...list]) : null
  }
  /** `self`: the receiver of the member the walk stands in and its class. */
  const access = (n, recv, name, use, list, self, rest) => {
    const having = classes.filter(e => answer(e, name, use, recv, list) !== null)
    if (!having.length || isLit(recv) || isArr(recv) && FORMS.has(recv[0]) || ctx.funcs.names.has(recv)) return
    if (self && recv === self.name && having.every(e => e === self.entry || !derives(e, self.entry) || same(e, self.entry, name, use)) && !stored.has(name)) {
      const own = answer(self.entry, name, use, recv, list)
      if (own !== null) replace(n, own)
      return
    }
    // (held together, in the order they are evaluated: what one does, the next reads)
    const hold = use === 'write' ? !isLit(list[0]) && typeof list[0] !== 'string' : list.some(a => some(a, x => x[0] === '=>' || x[0] === 'let' || x[0] === 'instanceof' && isBrand(x[2]), { skipArrow: false }))
    const held = [], local = (e) => { const t = temp(); held.push(['=', t, e]); return t }
    const r = hold || typeof recv !== 'string' ? local(recv) : recv
    const given = hold ? list.map(a => isLit(a) ? a : isArr(a) && a[0] === '...' ? ['...', local(a[1])] : local(a)) : list
    const was = n.slice(), tests = []
    let out = rest(r, given)
    for (let i = having.length; i--;) {
      const e = having[i], is = ['instanceof', r, e.brand]
      out = ['?:', stored.has(name) ? ['&&', is, ['!', ['__own', r, ['str', name], e.brand]]] : is, answer(e, name, use, r, given.map(cloneNode)), out]
      tests.push(out)
    }
    // (the outermost test is the node itself where nothing is held ahead of it)
    if (held.length) replace(n, sequence(['let', ...held], out)); else { replace(n, out); tests[tests.length - 1] = n }
    sites.push({ node: n, tests, was })
  }
  const derives = (e, base) => { for (let c = e; c; c = c.base ? ctx.transform.classes.get(c.base) : null) if (c.brand === base.brand) return true; return false }
  const same = (a, b, name, use) => (use === 'write' ? [ACCESSOR_SET] : ['', ACCESSOR_GET]).every(s => a.members.get(name + s) === b.members.get(name + s))
  const replace = (n, by) => { n.length = 0; for (const x of by) n.push(x) }

  const walk = (n, self) => {
    if (!isArr(n) || n[0] == null || n[0] === 'str') return
    const op = n[0]
    if (op === '=>') { walk(n[1], self); n[2] = bodied(n[2], () => walk(n[2], self)); return }
    if (op === '.' && isArr(n[1]) && n[1][0] === BUILTIN_MEMBER) { n[1] = n[1][1]; return }
    if (op === '()' && n.length > 2 && isArr(n[1])) {
      // (`super.toString()` is the array's own, whose text is `this.join()`: ECMA-262 23.1.3.36, 23.2.3.31)
      if (memberOf(n[1]) === 'toString' && n[2] == null && isArr(n[1][1]) && n[1][1][0] === BUILTIN_MEMBER) n[1] = ['.', n[1][1][1], 'join']
      const name = memberOf(n[1]), recv = n[1][1], own = isArr(recv) && (recv[0] === BUILTIN_MEMBER || recv[0] === '()' && recv[1] === BUILTIN_MEMBER)
      if (name === null) walk(n[1], self); else { if (own && recv[0] === BUILTIN_MEMBER) n[1][1] = recv[1]; else walk(recv, self) }
      for (let i = 2; i < n.length; i++) walk(n[i], self)
      if (name !== null && !own && names.has(name)) access(n, recv, name, 'call', commaList(n[2]), self, (r, list) => callOf([n[1][0], r, n[1][2]], list))
      return
    }
    const target = MUTATE_OPS.has(op) ? memberOf(n[1]) : null
    if (target !== null) {
      // (`x.m++` stores a step of the node it stores to: one node, read and written)
      const key = n[1] = n[1].slice(), recv = key[1]
      walk(recv, self)
      for (let i = 2; i < n.length; i++) walk(n[i], self)
      if (!setters.has(target)) return
      const of = (r) => [key[0], r, key[2]], store = (w, r, v) => access(w, r, target, 'write', [v], self, (q, [x]) => ['=', of(q), x])
      if (op === '=') { store(n, recv, n[2]); return }
      // (prepare wrote every other step of a member as an assignment)
      const by = COMPOUND_OPS.get(op), t = temp(), r = typeof recv === 'string' ? recv : temp(), was = n.slice(), from = sites.length
      const read = of(r), write = ['=', of(r), t]
      access(read, r, target, 'read', [], self, of)
      store(write, r, t)
      replace(n, sequence(['let', ...(r === recv ? [] : [['=', r, recv]]), ['=', t, [by, read, n[2]]]], write))
      // (one access of the program's: the node goes back whole, or not at all)
      const parts = sites.splice(from)
      if (parts.length) sites.push({ node: n, tests: parts.flatMap(s => s.tests), was })
      return
    }
    if (op === 'in' && n.length === 3 && isArr(n[1]) && (n[1][0] === 'str' || n[1][0] == null) && names.has(n[1][1])) {
      walk(n[2], self)
      const key = n[1]
      if (typeof n[2] === 'string' && !ctx.funcs.names.has(n[2])) {
        const was = n.slice(), x = n[2], having = classes.filter(e => ['', ACCESSOR_GET, ACCESSOR_SET].some(s => e.members.has(key[1] + s)))
        replace(n, ['?:', having.map(e => ['instanceof', x, e.brand]).reduce((a, b) => ['||', a, b]), ['bool', 1], ['in', key, x]])
        sites.push({ node: n, tests: [n], was })
      }
      return
    }
    for (let i = 1; i < n.length; i++) walk(n[i], self)
    const read = memberOf(n)
    if (read !== null && names.has(read)) { const recv = n[1], [form, , key] = n; access(n, recv, read, 'read', [], self, (r) => [form, r, key]) }
  }
  const selfOf = new Map()
  for (const e of classes) for (const fn of e.members.values()) if (!selfOf.has(fn) || derives(selfOf.get(fn), e)) selfOf.set(fn, e)
  if (funcs === null) for (const r of [ast, ...(ctx.module.moduleInits ?? [])]) walk(r, null)
  for (const f of funcs ?? ctx.funcs.list) if (!f.raw) {
    const entry = selfOf.get(f.name), self = entry ? { entry, name: f.sig.params[0].name } : null
    for (const r of Object.values(f.defaults ?? {})) walk(r, self)
    f.body = bodied(f.body, () => walk(f.body, self))
    // `x.constructor` of a value of no known kind (std/typed.js): an instance's class, ahead of its elements' constructor
    if (f.name.endsWith(CTOR_OF) && f.sig.std) for (let i = classes.length; i--;) f.body = ['?:', ['instanceof', f.sig.params[0].name, classes[i].brand], classes[i].factory, f.body]
  }
  return classes.length ? sites : null
}

/** Gives each access whose every test the summary answers no the node the program wrote. Returns whether any was. */
export function settleTypedClassSites(sites, summary) {
  let changed = false
  for (const { node, tests, was } of sites) if (tests.every(t => summary.decisionOf(t) === false)) {
    node.length = 0
    for (const x of was) node.push(x)
    changed = true
  }
  return changed
}

/** The classes over a typed array for the host (`jz:viewcls`): number, brand, and the host's class an instance is one of there, '' for the typed array itself. */
export const viewClassRows = () => typedClasses().map(e => [e.id, `${e.name}#${e.id}`, e.factory === NODE_BUFFER ? 'Buffer' : '']).sort((a, b) => a[0] - b[0])
