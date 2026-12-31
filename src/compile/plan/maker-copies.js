/**
 * A class whose instances are used for different things is a class for each use.
 *
 * `const names = new List(), sizes = new List()`: a class's methods are functions of the receiver, compiled once, so
 * what `add` stores and `get` answers is every list's: a text or a number, each read of a size asked which. A copy of
 * the class for the instances made at one place holds what they are handed alone: `sizes.get(i)` is a number.
 *
 * The places a class is made at (`new C(…)`, a call of its factory, jzify/classes.js) are grouped: two places whose
 * instances one binding, slot, element or result may hold are one group, for a copy each would make every use of that
 * value choose between two classes. A group is then told by what its instances are handed: the kinds of the arguments
 * of its constructions, of the calls of a method on a receiver of the group alone and of the stores of its fields.
 * Groups handed the same share a copy, and a class of one such lot (a vector of three numbers, however many places make
 * one) stays as it is.
 *
 * What is handed may be unknown for being read of a container that holds every use's (a list of blocks, handed blocks
 * another such list gave out): such a group has a copy until the program is told anew (`copyMakers`, a round), and the
 * copies that turn out to be handed the same are one again (`joinCopies`): the coarsest division in which two copies
 * are handed the same things, the copies among them told apart by their own (a partition refined until it stands).
 *
 * A copy is a class deriving from the original that declares anew the members its instances are seen to use: `x
 * instanceof C` holds for its instances, each reader of the class table knows a derived class, and a member no use was
 * seen of is the original's, which any instance may run. Its functions are the original's, a call of one of the class's
 * own in them the copy's: an instance a method makes of its own class is of the copy too. `constructor` is inherited:
 * it answers the class the source names. The places of the largest group, and every other use of the class, keep the
 * original. A place inside a method of another class that is copied stands once in each copy, and the next round tells
 * those apart (a list of lists, the nodes of a tree). A class the host holds stays whole: it knows one layout by its name.
 *
 * The copies of a program weigh at most as much as `ROOM` says of it, the smallest first.
 *
 * @module compile/plan/maker-copies
 */
import { ctx } from '../../ctx.js'
import { ACCESSOR_GET, ACCESSOR_SET, BIND, BRAND, CLASS_T, T, cloneNode, siteArgs, walkAst } from '../../ast.js'
import { frameRoots } from '../../function.js'
import { K, NULL_BITS, UNKNOWN, core, paramOf, tagOf, tagsOf, unknownKind } from '../../summary/kind.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { remakeClassDispatchers } from '../emit/class-dispatch.js'
import { materializeVariant, ownClosures } from '../variant.js'
import { nodeSize } from './common.js'

const INIT = CLASS_T + CLASS_T + 'init', FIELDS = CLASS_T + CLASS_T + 'fields'
const ROOM = 4000, SHARE = 0.5, MOST = 12   // (the nodes copies may add: a small program's, a large one's share of its own; the copies of one class a round)

const rootOf = (entry) => entry.copyOf ? ctx.transform.classes.get(entry.copyOf) : entry

/** The functions of a class, each function of the original → this class's: its factory, its initializers and its bases',
 *  its members and theirs, and their binders. */
const functionsOf = (entry) => {
  if (entry.own) return entry.own
  const own = new Map(), add = (name) => { if (ctx.funcs.map.has(name)) own.set(name, name) }
  for (let e = entry; e; e = e.base ? ctx.transform.classes.get(e.base) : null) {
    if (e === entry) add(e.factory)
    add(e.init); add(e.factory + FIELDS)
    for (const [m, fn] of e.methods) if (m !== 'constructor') { add(fn); add(fn + BIND) }
  }
  return own
}

/** The members an access of `name` may run. */
const forms = (name) => [name, name + ACCESSOR_GET, name + ACCESSOR_SET]

/** What an argument says of the class it is handed to: its tags (the missing apart), the layouts of an object, the kind
 *  of a typed array's and of an array's elements; null for nothing yet, `ANY` for anything. */
const ANY = '*'
const told = (view, k, depth = 0) => {
  const tags = tagsOf(core(k)) & ~NULL_BITS, tag = tagOf(core(k)), p = paramOf(k)
  if (tags === 0) return null
  if (unknownKind(k)) return ANY
  return { tags, sids: tag === K.OBJECT ? view.layoutsOfKind(k) : null, of: tag === K.TYPED && p !== UNKNOWN ? p : null,
    elem: tag === K.ARRAY && p !== UNKNOWN && depth < 3 ? told(view, view.elemOfKind(k), depth + 1) : null }
}
/** It as text, each layout by its name in `label`. */
const text = (f, label) => f === null ? '' : f === ANY ? ANY
  : `${f.tags}:${f.sids ? [...new Set(f.sids.map(sid => label.get(sid) ?? sid))].sort().join() : f.of ?? ''}[${text(f.elem, label)}]`
const textOf = (facts, label) => facts.includes(ANY) ? ANY : [...new Set(facts.map(f => text(f, label)))].sort().join('|')

/** Whether an object of a layout holds, itself or in what it holds, a value of more kinds than one: what a class of one
 *  use has none of, and a copy would tell apart. */
const mixes = () => {
  const { summary, schema } = ctx, view = summary.at(''), facts = new Map()
  // (what a value of kind `k` says of the layout holding it: null where it is mixed, else the layout it is of, or -1)
  const held = (k) => {
    const tags = tagsOf(core(k)) & ~NULL_BITS, tag = tagOf(core(k))
    if (tags === 0) return -1
    if (unknownKind(k) || (tags & tags - 1) !== 0) return null
    if (tag === K.OBJECT) { const layouts = view.layoutsOfKind(k); return layouts?.length === 1 ? layouts[0] : null }
    if (tag === K.TYPED) return paramOf(k) === UNKNOWN ? null : -1
    return tag !== K.ARRAY && tag !== K.HASH && tag !== K.MAP && tag !== K.SET ? -1 : paramOf(k) === UNKNOWN ? null : held(view.elemOfKind(k))
  }
  const factsOf = (sid) => {
    let f = facts.get(sid)
    if (!f) facts.set(sid, f = schema.list[sid].map(prop => held(summary.fieldKind(sid, prop))))
    return f
  }
  return (sid) => {
    const seen = new Set([sid])
    for (const at of seen) for (const f of factsOf(at)) { if (f === null) return true; if (f !== -1) seen.add(f) }
    return false
  }
}

/** What a lot of a class's instances is handed, by the way in: a constructor's parameter, a method's, a field. */
const note = (lot, view, at, args) => args.forEach((a, i) => {
  if (Array.isArray(a) && a[0] === '=>') return
  const f = told(view, view.kindOfExpr(a)), key = at + ' ' + i
  if (f === null) return
  const was = lot.handed.get(key)
  if (was) was.push(f); else lot.handed.set(key, [f])
})
const newLot = (more, members) => ({ handed: new Map(), members: new Set(members), ...more })
/** Whether what a group is handed is not known: a value of any kind among it, or nothing seen of a class whose members take something. */
const unknown = (g) => {
  if (!g.handed.size) return [...g.c.own.values()].some(fn => !fn.endsWith(BIND) && ctx.funcs.map.get(fn).sig.params.length > 1)
  for (const facts of g.handed.values()) if (facts.includes(ANY)) return true
  return false
}
/** Whether two lots are handed the same wherever both are handed something. */
const alike = (a, b, label) => {
  for (const [key, facts] of b.handed) if (a.handed.has(key) && textOf(facts, label) !== textOf(a.handed.get(key), label)) return false
  return true
}
/** Whether each is handed something the other is not, by its own way in, and not the same thing: what a list is handed by
 *  `add`, another by a store into its array. */
const apart = (a, b) => {
  const only = (x, y) => textOf([...x.handed].flatMap(([key, facts]) => y.handed.has(key) ? [] : facts), NO_LABELS), its = only(a, b), other = only(b, a)
  return its !== '' && other !== '' && its !== other
}
const pour = (into, lot) => {
  for (const [key, facts] of lot.handed) into.handed.set(key, [...into.handed.get(key) ?? [], ...facts])
  for (const m of lot.members) into.members.add(m)
}
const NO_LABELS = new Map()

/** The classes a copy may be made of, by factory (`its`: the functions an instance runs, a copy's own and the original's),
 *  the places each is made at and the accesses of a name one has. */
const census = (ast) => {
  const { classes, hostClasses } = ctx.transform, { funcs, summary } = ctx
  const byFactory = new Map(), byMember = new Map(), uses = [], loose = new Set()   // (loose: the names read of a value that may be anything)
  let whole = 0
  for (const e of classes.values()) {
    if (e.typed || e.nominal || e.linked || e.nativeCollection || !e.liftedStatics || hostClasses?.some(h => h.brand === e.brand)) continue
    const f = funcs.map.get(e.factory), sid = ctx.schema.sidOfBrand(e.brand)
    if (!f || f.raw || sid == null || ![e.init, ...e.methods.values()].every(name => funcs.map.has(name))) continue
    const own = functionsOf(e), root = rootOf(e)
    const c = { entry: e, root, sid, own, its: new Set([...functionsOf(root).keys(), ...own.values()]), sites: [], inner: new Set(), lost: false }
    byFactory.set(e.factory, c)
    for (const m of new Set([...e.methods.keys(), ...ctx.schema.list[sid]])) { const l = byMember.get(m); if (l) l.push(c); else byMember.set(m, [c]) }
  }
  if (!byFactory.size) return null
  const scan = (f, view, root) => {
    whole += nodeSize(root)
    const views = [view]
    walkAst(root, { enter: (n) => {
      const at = views[views.length - 1]
      if (n[0] === '=>') {
        const id = summary.closureIdOfBody(n[2])
        if (id !== undefined && summary.unreached(id)) return false
        views.push(summary.at(n[1]) ?? at)
        return
      }
      const use = (m, args, by = m[2]) => {
        const having = forms(m[2]).flatMap(k => byMember.get(k) ?? []); if (!having.length) return
        if (unknownKind(at.kindOfExpr(m[1]))) loose.add(m[2]); else uses.push({ fn: f?.name, view: at, recv: m[1], name: m[2], by, args, having })
      }
      // (what the array a slot holds is handed, past the class's members: `list.items[i] = v`, `list.items.push(v)`)
      const member = (m) => Array.isArray(m) && m[0] === '.'
      if (n[0] === '=' && Array.isArray(n[1]) && n[1][0] === '[]' && member(n[1][1])) use(n[1][1], [n[2]], n[1][1][2] + '[]')
      else if (n[0] === '()' && member(n[1]) && (n[1][2] === 'push' || n[1][2] === 'unshift') && member(n[1][1])) for (const a of siteArgs(n)) use(n[1][1], [a], n[1][1][2] + '[]')
      if (n[0] === '.') use(n, null)
      else if (n[0] === '=' && Array.isArray(n[1]) && n[1][0] === '.') use(n[1], [n[2]])
      else if (n[0] === '()' && Array.isArray(n[1]) && n[1][0] === '.') use(n[1], siteArgs(n))
      const c = n[0] === '()' && typeof n[1] === 'string' ? byFactory.get(n[1]) : undefined
      if (!c) return
      const sites = at.sitesOfExpr(n)
      if (sites?.length !== 1) c.lost = true
      else if (f && c.its.has(f.name)) c.inner.add(sites[0])
      else c.sites.push({ node: n, sid: sites[0], view: at, root })
    }, exit: (n) => { if (n[0] === '=>') views.pop() } })
  }
  for (const r of [ast, ...ctx.module.moduleInits ?? []]) scan(null, summary.at(''), r)
  for (const f of funcs.list) if (f.body && !f.raw && !f.sig?.dispatcher && !summary.unreached(f.name)) for (const r of frameRoots(f)) scan(f, summary.at(f.sig), r)
  return { byFactory, uses, loose, whole }
}

/** The sets of `items` a set of `met` joins, by the item each of its members is of. */
const joined = (items, met, itemOf) => {
  const up = new Map(items.map(i => [i, i])), find = (i) => { while (up.get(i) !== i) i = up.get(i); return i }
  for (const set of met) { const here = set.map(itemOf).filter(i => up.has(i)); for (let i = 1; i < here.length; i++) up.set(find(here[i]), find(here[0])) }
  return find
}
/** The sets of sites that meet, by class (`keyOf` a class's, a family's own when the copies are one with it). */
const sitesMet = (seen, keyOf) => {
  const bySid = new Map(), owners = new Map(), NONE = new Set()
  for (const c of seen.byFactory.values()) {
    const key = keyOf(c)
    bySid.set(c.sid, key)
    for (const fn of c.its) { const l = owners.get(fn); if (l) l.add(key); else owners.set(fn, new Set([key])) }
  }
  return ctx.summary.sitesMet(sid => bySid.get(sid), scope => ctx.funcs.map.get(scope)?.sig?.dispatcher ? null : owners.get(scope) ?? NONE)
}

/** The places of a class grouped by the instances that meet, one made some other way (the class called as a value) with the rest. */
const REST = -1
const groupsOf = (c, met, loose) => {
  const sids = new Set(c.sites.map(s => s.sid)), groups = new Map()
  const find = joined([REST, ...sids], (met ?? []).map(set => set.filter(s => !c.inner.has(s))), s => sids.has(s) ? s : REST)
  for (const s of c.sites) {
    const id = find(s.sid)
    let g = groups.get(id)
    if (!g) groups.set(id, g = newLot({ c, rest: id === find(REST), sites: [] }, loose))
    g.sites.push(s)
  }
  c.groupOf = (sid) => sids.has(sid) ? groups.get(find(sid)) : undefined
  return [...groups.values()]
}

/** The functions of the class `c` a use of `members` runs, by the original's: what makes an instance, those members, and what each calls. */
const reached = ({ c, members }) => {
  const root = c.root, out = new Set(), work = [root.factory, root.init, root.factory + FIELDS]
  const all = functionsOf(root), back = new Map([...c.own].map(([fn, its]) => [its, fn]))
  const member = (name) => { for (const m of forms(name)) if (m !== 'constructor' && root.methods.has(m)) work.push(root.methods.get(m)) }
  for (const m of members) member(m)
  while (work.length) {
    const fn = work.pop()
    if (!all.has(fn) || out.has(fn)) continue
    out.add(fn)
    if (all.has(fn + BIND)) out.add(fn + BIND)
    for (const r of frameRoots(ctx.funcs.map.get(c.own.get(fn) ?? fn))) walkAst(r, { enter: (n) => {
      if (n[0] === '.') member(n[2])
      else if (n[0] === '()' && typeof n[1] === 'string') work.push(back.get(n[1]) ?? n[1])
    } })
  }
  return out
}

/** Each class with what its instances are handed and used by, whichever of its places made them: `lot` of each. */
const lotsOf = ({ byFactory, uses, loose }) => {
  const bySid = new Map()
  for (const c of byFactory.values()) { bySid.set(c.sid, c); c.lot = newLot({ c }, loose); for (const s of c.sites) note(c.lot, s.view, '', siteArgs(s.node)) }
  for (const { fn, view, recv, name, by, args } of uses) for (const sid of view.layoutsOfKind(view.kindOfExpr(recv)) ?? []) {
    const c = bySid.get(sid)
    if (!c || c.its.has(fn)) continue
    c.lot.members.add(name)
    if (args) note(c.lot, view, by, args)
  }
}

/** The members a copy's instances turned out to use, its receivers known since it was made: its own too. */
const completed = (seen) => {
  let any = false
  for (const c of seen.byFactory.values()) if (c.entry.copyOf) {
    const fns = [...reached(c.lot)].filter(fn => !c.own.has(fn))
    if (!fns.length) continue
    copyFunctions(c.root, c.entry, fns)
    any = true
  }
  return any
}

/** One round of copies: whether any was made. */
export const copyMakers = (ast) => {
  const { classes, openMembers } = ctx.transform
  if (!classes?.size || openMembers) return false
  const seen = census(ast)
  if (!seen) return false
  if (ctx.plans.makerCopies) { lotsOf(seen); if (completed(seen)) { settle([]); return true } }
  const mixed = mixes(), makers = [...seen.byFactory.values()].filter(c => !c.lost && c.sites.length > 1 && mixed(c.sid))
  if (!makers.length) return false
  const met = sitesMet(seen, c => c), lots = new Set()
  for (const c of makers) if ((c.groups = groupsOf(c, met.get(c), seen.loose)).length > 1) lots.add(c)
  if (!lots.size) return false
  for (const c of lots) for (const g of c.groups) for (const s of g.sites) note(g, s.view, '', siteArgs(s.node))
  for (const { fn, view, recv, name, by, args, having } of seen.uses) {
    if (!having.some(c => lots.has(c))) continue
    const sites = view.sitesOfExpr(recv)
    for (const c of new Set(having)) if (lots.has(c) && !c.its.has(fn)) {
      const groups = new Set(sites?.map(c.groupOf) ?? [])
      groups.delete(undefined)
      for (const g of groups) { g.members.add(name); if (args) note(g, view, by, args) }
    }
  }
  // Groups handed the same are one, the largest first, and each but the first has a copy, the smallest while there is room.
  const jobs = []
  for (const c of lots) {
    const kept = []
    for (const g of c.groups.sort((a, b) => b.rest - a.rest || b.sites.length - a.sites.length)) {
      const like = unknown(g) ? undefined : kept.find(l => !unknown(l) && alike(l, g, NO_LABELS) && !apart(l, g))
      if (like) { like.sites.push(...g.sites); pour(like, g) } else kept.push(g)
    }
    for (const g of kept.slice(1, MOST + 1)) {
      g.fns = reached(g)
      g.size = [...g.fns].reduce((n, fn) => n + nodeSize(ctx.funcs.map.get(c.own.get(fn) ?? fn).body), 0)
      jobs.push(g)
    }
  }
  let room = ctx.plans.makerRoom ??= Math.max(ROOM, seen.whole * SHARE)
  const made = jobs.sort((a, b) => a.size - b.size).filter(g => g.size <= room && (room -= g.size, true)), touched = new Set()
  if (!made.length) return false
  ctx.plans.makerRoom = room
  // The places first: a class's copy takes the places in it as this round leaves them.
  for (const g of made) {
    const n = ctx.plans.makerCopies = (ctx.plans.makerCopies ?? 0) + 1, root = rootOf(g.c.entry)
    g.brand = root.brand + CLASS_T + n
    g.factory = `${root.factory}${T}m${n}`
    for (const s of g.sites) { s.node[1] = g.factory; touched.add(s.root) }
  }
  for (const { c, fns, factory, brand } of made) {
    const { root } = c, hidden = ctx.transform.classMembers
    if (hidden?.has(root.brand)) hidden.set(brand, hidden.get(root.brand))
    ctx.plans.makerLayouts ??= ctx.schema.list.length
    ctx.schema.register([...ctx.schema.list[c.sid]], brand)
    const entry = { ...root, brand, factory, init: factory + INIT, base: root.brand, copyOf: root.brand, own: new Map() }
    classes.set(brand, entry)
    copyFunctions(c.entry, entry, fns)
  }
  settle(touched)
  return true
}

/** The functions `fns` of the class `from` (by the original's) as `to`'s own, a call in them of one of `from`'s one of `to`'s. */
const copyFunctions = (from, to, fns) => {
  const { funcs, schema } = ctx, root = rootOf(from), its = functionsOf(from), name = new Map()
  const sid = schema.sidOfBrand(from.brand), own = schema.sidOfBrand(to.brand)
  for (const fn of fns) to.own.set(fn, fn === root.factory ? to.factory : fn === root.init ? to.init
    : fn.startsWith(root.factory + CLASS_T) ? to.factory + fn.slice(root.factory.length) : to.factory + CLASS_T + fn)
  for (const [fn, mine] of to.own) { name.set(fn, mine); if (its.has(fn)) name.set(its.get(fn), mine) }
  // a binding of the instance's layout is one of the copy's
  const bound = (n) => {
    if (typeof n !== 'string' || schema.vars.get(n) !== sid) return n
    const alias = n + T + own
    schema.vars.set(alias, own)
    return alias
  }
  const renamed = (n) => {
    if (!Array.isArray(n)) return bound(n)
    const op = n[0]
    if (op == null || op === 'str' || op === '//' || op === '`') return n
    if (op === ':') { if (n[1] === from.brand) n[1] = to.brand; n[2] = renamed(n[2]); return n }
    if (op === '.' || op === '?.' || op === 'instanceof') { n[1] = renamed(n[1]); return n }
    if (op === '()' && name.has(n[1])) n[1] = name.get(n[1])
    for (let i = 1; i < n.length; i++) n[i] = renamed(n[i])
    return n
  }
  for (const fn of fns) {
    const source = funcs.map.get(its.get(fn) ?? fn), origin = funcs.map.get(fn), key = to.own.get(fn)
    const copy = materializeVariant({ origin, key, name: key, kind: 'maker', body: ownClosures(cloneNode(source.body)), fallback: origin })
    copy.body = renamed(copy.body)
    for (const p of copy.sig.params) p.name = bound(p.name)
    if (source.defaults) copy.defaults = Object.fromEntries(Object.entries(source.defaults).map(([p, d]) => [bound(p), renamed(ownClosures(cloneNode(d)))]))
    if (copy.rest) copy.rest = bound(copy.rest)
  }
  const of = (members) => members && new Map([...members].map(([m, fn]) => [m, to.own.get(fn) ?? fn]))
  to.methods = of(root.methods); to.members = of(root.members)
}

/** What reads the classes and what was rewritten made anew. */
const settle = (touched) => {
  remakeClassDispatchers()
  for (const root of touched) invalidateProgramFactsCache(root)
  invalidateBodies([...touched])
}

/** The layouts of the copies there are, side by side: none for a class that is gone, where no other was registered among them. */
const layoutsAnew = () => {
  const { schema, transform: { classes } } = ctx, from = ctx.plans.makerLayouts, brands = schema.list.slice(from).map((_, i) => schema.brandOf(from + i))
  if (!brands.every(brand => brand?.includes(CLASS_T, BRAND.length))) return
  const kept = brands.flatMap((brand, i) => classes.has(brand) ? [[brand, schema.list[from + i], from + i]] : []), to = new Map()
  schema.takeBack(from)
  for (const [brand, keys, sid] of kept) to.set(sid, schema.register(keys, brand))
  for (const [name, sid] of schema.vars) if (sid >= from) { if (to.has(sid)) schema.vars.set(name, to.get(sid)); else schema.vars.delete(name) }
}

/** The copies that turned out to be handed the same, one again: whether any two were. */
export const joinCopies = (ast) => {
  const { classes } = ctx.transform, { funcs } = ctx
  if (!ctx.plans.makerCopies) return false
  const seen = census(ast)
  lotsOf(seen)
  // (and by what their slots hold: a value a use stored in the array of a slot was handed to no member)
  for (const c of seen.byFactory.values()) for (const prop of ctx.schema.list[c.sid]) {
    const f = told(ctx.summary.at(''), ctx.summary.fieldKind(c.sid, prop))
    if (f !== null) c.lot.handed.set('= ' + prop, [f])
  }
  // Every class one with its copies, those that meet and those an unknown value may be together, then divided by what
  // each is handed, the classes among it by the division so far.
  const families = new Map(), met = sitesMet(seen, c => c.root), layoutOf = ctx.summary.layoutOfSite, byRoot = (x, y) => !!x.entry.copyOf - !!y.entry.copyOf
  for (const c of seen.byFactory.values()) { const l = families.get(c.root); if (l) l.push(c); else families.set(c.root, [c]) }
  let blocks = []   // (each the classes that are one so far, in lots no division parts)
  for (const [root, family] of families) {
    if (family.length < 2) continue
    const sids = family.map(c => c.sid), lots = new Map()
    const find = joined(sids, [...(met.get(root) ?? []).map(set => set.map(layoutOf)), sids.filter(ctx.summary.layoutLost)], sid => sid)
    for (const c of family) { let l = lots.get(find(c.sid)); if (!l) lots.set(find(c.sid), l = newLot({ cs: [] })); l.cs.push(c); pour(l, c.lot) }
    blocks.push([...lots.values()])
  }
  for (let count = -1; count !== blocks.length;) {
    count = blocks.length
    const label = new Map()
    blocks.forEach((b, i) => { for (const l of b) for (const c of l.cs) label.set(c.sid, 'b' + i) })
    blocks = blocks.flatMap(b => {
      const parts = []   // (each its lots, and what they are handed together)
      for (const l of b) {
        let part = parts.find(p => alike(p.all, l, label))
        if (!part) parts.push(part = { lots: [], all: newLot() })
        part.lots.push(l)
        pour(part.all, l)
      }
      return parts.map(p => p.lots)
    })
  }
  const gone = new Map(), touched = new Set()
  for (const lots of blocks) {
    const [kept, ...rest] = lots.flatMap(l => l.cs).sort(byRoot)
    for (const c of rest) {
      if (kept.entry.copyOf) copyFunctions(c.entry, kept.entry, [...c.own.keys()].filter(fn => !kept.own.has(fn)))
      gone.set(c.entry.factory, kept.entry.factory)
      classes.delete(c.entry.brand)
    }
  }
  if (!gone.size) return false
  const dead = new Set([...seen.byFactory.values()].filter(c => gone.has(c.entry.factory)).flatMap(c => [...c.own.values()]))
  funcs.list = funcs.list.filter(f => !dead.has(f.name))
  if (funcs.pendingVariants) funcs.pendingVariants = funcs.pendingVariants.filter(v => !dead.has(v.variant.name))
  for (const fn of dead) { funcs.map.delete(fn); funcs.names.delete(fn) }
  const retarget = (root) => walkAst(root, { enter: (n) => { if (n[0] === '()' && gone.has(n[1])) { n[1] = gone.get(n[1]); touched.add(root) } } })
  for (const r of [ast, ...ctx.module.moduleInits ?? []]) retarget(r)
  for (const f of funcs.list) if (f.body && !f.raw) frameRoots(f).forEach(retarget)
  layoutsAnew()
  settle(touched)
  return true
}
