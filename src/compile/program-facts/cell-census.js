/**
 * The census of the program's cells (type/cell-numbers.js): what every store of
 * a field of a layout keeps to, and of a parameter every call of which the
 * program shows. A field's store is its value in an object literal or a write
 * `o.k = v` through a receiver of a known layout; a parameter's is the argument
 * of a call, or a write in its function or a closure of it.
 *
 * The result is a rung (summary/num-range.js `RUNGS`): `ctx.schema.slotRungs`
 * by layout and slot, and `rung` on the parameter. A raw load of a slot as a
 * word asks the summary's kind of the field too: a literal this census did not
 * see may store a string under the same layout.
 *
 * It is taken with the program's facts, over the fields alone, and once more
 * where narrowing has settled the parameters and the elements' layouts
 * (`paramReps`), over both and from the top: emission reads that one.
 *
 * @module program-facts/cell-census
 */
import { DBG_INVARIANTS } from '../../debug.js'
import { MUTATE_OPS, isTdzValue } from '../../ast.js'
import { ctx, getFactStore } from '../../ctx.js'
import { ANY, K, hasTag, tagOf } from '../../summary/kind.js'
import { WORD } from '../../summary/num-range.js'
import { staticObjectProps } from '../../static.js'
import { numberCell, openCell, cellFlows, settleCells } from '../../type/cell-numbers.js'
import { collectSlotWriteHazards, applySlotWriteHazards } from './slot-write-hazards.js'
import { collectBodyElemSids } from './shared.js'
import { frameNode } from '../../function.js'
import { mixedBoolKind } from '../../kind.js'
import { isExported } from '../func-exports.js'

// The field a member names: `o.k`, and `o['k']` with a key the text states.
const keyOf = (t) => t[0] === '.' ? t[2]
  : t[0] === '[]' && Array.isArray(t[2]) && (t[2][0] == null || t[2][0] === 'str') && typeof t[2][1] === 'string' ? t[2][1] : null
const storesField = (n) => n[0] === '{}' ? !!staticObjectProps(n.slice(1))
  : MUTATE_OPS.has(n[0]) && Array.isArray(n[1]) && typeof n[1][1] === 'string' && keyOf(n[1]) != null

/** The cells of the parameters whose every value the program's calls show, by function: of one no code but a call by
 *  its name reaches; a Number at every call (a Boolean's atom or a missing value is no integer), no default, no rest. */
const paramCells = (addressTaken) => {
  const cells = new Map()
  for (const func of ctx.funcs.list) {
    if (!func.body || func.raw || isExported(func) || addressTaken.has(func.name)) continue
    const view = ctx.summary.at(func.sig), rest = func.rest ? func.sig.params.length - 1 : -1
    let any = false
    const own = func.sig.params.map((p, k) => {
      if (k === rest || p.type !== 'f64' || p.ptrKind != null || func.defaults?.[p.name] != null) return null
      const kind = view.paramKindOf(p.name)
      if (tagOf(kind) !== K.NUMBER || hasTag(kind, K.NULLISH) || hasTag(kind, K.ABSENT)) return null
      any = true
      return numberCell()
    })
    if (any) cells.set(func, own)
  }
  return cells
}
const namesOf = (func, own) => {
  const names = new Map()
  for (let k = 0; k < own.length; k++) if (own[k]) names.set(func.sig.params[k].name, own[k])
  return names
}

export function censusCells(ast, opts) {
  if (!ctx.schema?.register) return
  const { paramReps = null, callSites = null, addressTaken = null } = opts ?? {}
  const hazards = collectSlotWriteHazards(ast, opts)
  // (the early census goes on from the one before: a rung only falls, and a flow walked before answers while those it read stand)
  const slots = ctx.schema.slotCells
  if (paramReps) slots.clear()
  const slotCell = (sid, i) => {
    let cells = slots.get(sid)
    if (!cells) slots.set(sid, cells = [])
    while (cells.length <= i) cells.push(numberCell())
    return cells[i]
  }
  // A receiver's layout: of an element of an array of one (`const p = ps[i]`, known past narrowing), or the one the summary gives.
  const reps = ctx.func.localReps
  const fieldOf = (obj, prop, sids) => {
    const sid = sids?.get(obj) ?? reps?.get(obj)?.schemaId ?? ctx.summary?.objectSidOfExpr(obj)
    const i = sid == null ? -1 : ctx.schema.list[sid]?.indexOf(prop) ?? -1
    return i < 0 ? null : slotCell(sid, i)
  }

  // The flows: the module's statements, each function's frame (a default runs in it), and the closures among them.
  const params = callSites && ctx.transform.optimize?.intervalRanges === true ? paramCells(addressTaken) : new Map()
  const roots = ast ? [{ body: ast, sig: null }] : []
  for (const func of ctx.funcs.list) if (func.body && !func.raw) {
    const own = params.get(func)
    roots.push({ body: frameNode(func), sig: func.sig, sids: collectBodyElemSids(func, paramReps), names: own ? namesOf(func, own) : null })
  }
  if (ctx.module.moduleInits && (params.size || ctx.module.initFacts?.hasSchemaLiterals)) for (const body of ctx.module.moduleInits) roots.push({ body, sig: null })
  // A call stores its arguments; one with no call in the program's text stores anything.
  const calls = new Map(), called = new Set(), FIELD = []
  if (params.size) for (const cs of callSites) {
    const func = ctx.funcs.map.get(cs.callee), own = params.get(func)
    if (!own) continue
    called.add(func)
    if (cs.synthetic) for (const c of own) openCell(c)
    else calls.set(cs.node, own)
  }
  const flows = cellFlows(roots, n => {
    const own = n[0] === '()' ? calls.get(n) : null
    if (!own) return storesField(n) ? FIELD : null
    calls.delete(n)
    return own
  })
  // (a call no flow holds)
  for (const own of calls.values()) for (const c of own) openCell(c)
  // The fields' cells, the flows known: a literal's layout is registered as its flow is reached.
  for (const f of flows) for (const [n, to] of f.stores) {
    if (to !== FIELD) continue
    if (n[0] !== '{}') {
      // (through a receiver of no known layout it is a hazard of the field's name: collectSlotWriteHazards)
      const c = fieldOf(n[1][1], keyOf(n[1]), f.root.sids)
      if (c) c.stored = true
      f.stores.set(n, c)
      continue
    }
    const parsed = staticObjectProps(n.slice(1))
    // a class instance's literal is its class's schema (the brand salts the id): its `undefined` inits are writes of
    // the slots the constructor's stores reach. The slots stand in the layout's order, which a key that is a number
    // makes another than the text's. (A frame field's TDZ value is no write: its binding's steps are.)
    const sid = ctx.schema.register(parsed.names, parsed.brand), layout = ctx.schema.list[sid], into = []
    for (let i = 0; i < parsed.values.length; i++) {
      const c = isTdzValue(parsed.values[i]) ? null : slotCell(sid, layout.indexOf(parsed.names[i]))
      if (c) c.stored = true
      into.push(c)
    }
    f.stores.set(n, into)
  }
  // The stores no flow shows: by a key of the run, a copy of an object's fields, the host's.
  applySlotWriteHazards(hazards, (sid, i) => openCell(slotCell(sid, i)))
  // A slot holding a Boolean beside a number holds the Boolean's atom (a store boxes it, ir/sentinels.js
  // carrierF64): its bits are no integer, whatever the integer a Boolean converts to.
  if (ctx.summary) for (let sid = 0; sid < ctx.schema.list.length; sid++) {
    const props = ctx.schema.list[sid]
    for (let i = 0; i < props.length; i++) if (mixedBoolKind(ctx.summary.fieldKind(sid, props[i]))) openCell(slotCell(sid, i))
  }
  settleCells(flows, (e, root) => typeof e[1] === 'string' ? fieldOf(e[1], e[2], root.sids) : null, paramReps ? null : getFactStore().programFacts.slotWalks)

  // (a function no call reaches proves nothing of its parameters)
  for (const func of called) { const own = params.get(func); for (let k = 0; k < own.length; k++) if (own[k]) func.sig.params[k].rung = own[k].rung }
  const rungs = ctx.schema.slotRungs
  rungs.clear()
  for (const [sid, cells] of slots) rungs.set(sid, cells.map(c => c.stored ? c.rung : 0))
  // A slot that holds a BigInt is no word: a raw load would read a pointer's low half.
  // (An open summary admits every kind; it proves no BigInt.)
  if (DBG_INVARIANTS) for (const [sid, held] of rungs) for (let i = 0; i < held.length; i++) {
    const kind = ctx.summary?.fieldKind(sid, ctx.schema.list[sid][i]) ?? 0
    if (held[i] === WORD && kind !== ANY && hasTag(kind, K.BIGINT)) throw new Error(`cell census: slot ${i} of schema ${sid} is a word and takes a BigInt`)
  }
}
