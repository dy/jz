/**
 * A loop reading elements of a name that may hold a typed array or something
 * else runs, where it holds the typed array, as a copy over a fresh name of
 * that array's kind.
 *
 * `exc = exciter === 'impulse' ? impulse : exciter` (a Float32Array, or a
 * string a caller passed), then `exc[i]` and `exc.length` per sample: a value
 * of several kinds, so each read dispatches on what it holds. Where
 * `exc instanceof Float32Array`, a copy of the loop over `const exc′ = exc`
 * reads its elements as Float32 loads (summary: the class test proves the
 * element kind); the loop itself is the other arm. The same values are read
 * in the same order, so what the program does is the same in both.
 *
 * The names: those the loop reads elements or a length of, and writes
 * nowhere in it, whose kind holds a typed array among other kinds (or a typed
 * array of an element kind it does not know); the class, the one typed array
 * constructor their writes name (a `new Float32Array(…)`, an arm of a
 * conditional of one). A loop with a closure, a label or a suspension in it
 * is left alone, and one too large to copy twice.
 *
 * @module compile/plan/kind-split
 */
import { ctx } from '../../ctx.js'
import { T, ASSIGN_OPS, TYPEOF, extractParams, isReassigned, some, typeofPredicate, walkAst } from '../../ast.js'
import { freshId } from '../../ir.js'
import { cloneWithSubst } from '../../type.js'
import { collectBindings, nodeSize } from './common.js'
import { SOURCE_FULL, kernelLoop } from '../../growth.js'
import { K, core, hasTag, isNullable, tagOf, typedAux, UNKNOWN } from '../../summary/kind.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { frameNode } from '../../function.js'
import { closureCensus } from '../loop-model.js'
import { jsstringShaped } from '../narrow/jsstring-carrier.js'

const LOOPS = new Set(['for', 'while'])
const MAX_SIZE = 4000, MAX_CTORS = 3, MAX_ARMS = 4

/** The names `node` reads elements (`x[i]`) or a length (`x.length`) of. */
const receivers = (node) => {
  const out = new Set()
  walkAst(node, { enter: (n) => {
    if (n[0] === '=>') return false
    if ((n[0] === '[]' || n[0] === '?.[]') && typeof n[1] === 'string') out.add(n[1])
    if ((n[0] === '.' || n[0] === '?.') && n[2] === 'length' && typeof n[1] === 'string') out.add(n[1])
  } })
  return out
}

// The class of an arm for a name the loop reads as a string: its test is `typeof`'s.
const STRING = 'string'
/** The names `node` calls a string's unit reader on (`x.charCodeAt(i)`, `x.codePointAt(i)`). */
const unitReaders = (node) => {
  const out = new Set()
  walkAst(node, { enter: (n) => {
    if (n[0] === '=>') return false
    const c = n[0] === '()' ? n[1] : null
    if (Array.isArray(c) && c[0] === '.' && typeof c[1] === 'string' && (c[2] === 'charCodeAt' || c[2] === 'codePointAt')) out.add(c[1])
  } })
  return out
}

/** The names `node` reads units of as text: `x[i]` compared with a literal of one unit or none, where it
 *  is read or through a name it is written to (`const c = x[i]`, `c = i < n ? x[i] : ''`) that is compared
 *  with one or asked its code. An array of strings reads so too: the copy is for where the name holds a string. */
const COMPARES = new Set(['===', '!==', '==', '!=', '<', '<=', '>', '>='])
const unitLit = (e) => Array.isArray(e) && e[0] === 'str' && typeof e[1] === 'string' && e[1].length <= 1
const textReaders = (node) => {
  const out = new Set(), held = unitReaders(node), writes = []
  const indexed = (e) => {
    if (!Array.isArray(e)) return
    if (e[0] === '[]' && e.length === 3 && typeof e[1] === 'string') out.add(e[1])
    else if (e[0] === '?:' && e.length === 4) { indexed(e[2]); indexed(e[3]) }
  }
  const operand = (e) => { if (typeof e === 'string') held.add(e); else if (Array.isArray(e) && e[0] === '=' && typeof e[1] === 'string') held.add(e[1]); else indexed(e) }
  walkAst(node, { enter: (n) => {
    if (n[0] === '=>') return false
    if (COMPARES.has(n[0]) && n.length === 3) { if (unitLit(n[2])) operand(n[1]); else if (unitLit(n[1])) operand(n[2]) }
    if (n[0] === '=' && n.length === 3 && typeof n[1] === 'string') writes.push(n)
  } })
  for (const w of writes) if (held.has(w[1])) indexed(w[2])
  // (`for (const c of x)` reads the array prepare makes of `x`, a string's code points: the name read is `x`)
  for (const w of writes) if (out.has(w[1]) && Array.isArray(w[2]) && w[2][0] === '()' && w[2][1] === '__iter_arr') { out.delete(w[1]); if (typeof w[2][2] === 'string') out.add(w[2][2]) }
  return out
}

/** `typeof name === 'string'` as prepare writes it: the typeof against its code (ast.js TYPEOF). */
const stringTest = (name) => ['===', ['typeof', name], [null, TYPEOF.string]]
/** Whether `cond`, answering `sense`, proves `name` a string (`typeof name === 'string'` under `!`, `&&`, `||`). */
const provesString = (cond, sense, name) => {
  if (!Array.isArray(cond)) return false
  const op = cond[0]
  if (op === '!') return provesString(cond[1], !sense, name)
  if ((op === '&&' && sense) || (op === '||' && !sense)) return provesString(cond[1], sense, name) || provesString(cond[2], sense, name)
  const t = typeofPredicate(cond)
  return t != null && t.name === name && (t.code === TYPEOF.string || t.code === 'string') && t.eq === sense
}
/** Whether a statement always leaves the list it stands in. */
const leaves = (n) => Array.isArray(n) && (n[0] === 'return' || n[0] === 'throw' || n[0] === 'break' || n[0] === 'continue' ||
  ((n[0] === '{}' || n[0] === ';') && n.length > 1 && leaves(n[n.length - 1])))
/** Whether `loop` is reached in `n` only where `name` (never written in the function) is a string:
 *  in the arm of a test that proves it, or past an `if` that leaves where it is none. Null where
 *  `n` does not hold the loop. */
const reachedAsString = (n, loop, name, proved) => {
  if (n === loop) return proved
  if (!Array.isArray(n) || n[0] === '=>') return null
  if (n[0] === ';') {
    for (let i = 1; i < n.length; i++) {
      const r = reachedAsString(n[i], loop, name, proved)
      if (r != null) return r
      const st = n[i]
      if (Array.isArray(st) && st[0] === 'if' && st.length === 3 && leaves(st[2]) && provesString(st[1], false, name)) proved = true
    }
    return null
  }
  if (n[0] === 'if') {
    const then = reachedAsString(n[2], loop, name, proved || provesString(n[1], true, name))
    if (then != null) return then
    return n.length > 3 ? reachedAsString(n[3], loop, name, proved || provesString(n[1], false, name)) : null
  }
  for (let i = 1; i < n.length; i++) { const r = reachedAsString(n[i], loop, name, proved); if (r != null) return r }
  return null
}

/** The names `body` declares as the length of a name (`const n = s.length`), each by that name. */
const lengthNames = (body) => {
  const out = new Map()
  walkAst(body, { enter: (n) => {
    if (n[0] === '=>') return false
    if (n[0] !== 'let' && n[0] !== 'const') return
    for (let i = 1; i < n.length; i++) {
      const d = n[i], v = Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[2] : null
      if (Array.isArray(v) && v[0] === '.' && v[2] === 'length' && typeof v[1] === 'string') out.set(d[1], v[1])
    }
  } })
  return out
}
/** Whether `node` names `name`, property names aside. */
const names = (node, name) => typeof node === 'string' ? node === name
  : Array.isArray(node) && node[0] != null && node[0] !== 'str' &&
    (node[0] === '.' || node[0] === '?.' ? names(node[1], name) : node.some((c, i) => i > 0 && names(c, name)))

/** The names `node` writes (an assignment's or an update's target). */
const writtenIn = (node) => {
  const out = new Set()
  walkAst(node, { enter: (n) => {
    if ((ASSIGN_OPS.has(n[0]) || n[0] === '++' || n[0] === '--') && typeof n[1] === 'string') out.add(n[1])
  } })
  return out
}

/** Each value `name` is given in `body` (a declaration's or an assignment's), or null for one of no value. */
const valuesOf = (body, name) => {
  const out = []
  walkAst(body, { enter: (n) => {
    if (n[0] === '=>') return false
    if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) {
      if (n[i] === name) out.push(null)
      else if (Array.isArray(n[i]) && n[i][0] === '=' && n[i][1] === name) out.push(n[i][2])
    }
    else if (n[0] === '=' && n[1] === name) out.push(n[2])
    else if (ASSIGN_OPS.has(n[0]) && n[1] === name) out.push(null)
  } })
  return out
}

const ctorName = (c) => { const m = typeof c === 'string' && /^new\.(\w+Array)(\.view|\.anyview)?$/.exec(c); return m ? m[1] : null }

/** The typed array constructor names the leaves of `e` (its conditional's arms,
 *  its `||`/`??` operands) hold: through a local's values, and a parameter's
 *  (an element of one, of the argument list a rest parameter gathers) by what
 *  the function's callers pass there (`f([out[0], out[1]])`, `f(out[0])`). A
 *  caller's argument of no one constructor that is a parameter of the function
 *  the call sits in, never reassigned (`source`, which a tracker's closure hands
 *  on), is what that function's callers pass, two functions out. */
const ctorsOf = (e, cx, out, depth = 0) => {
  for (const [view, x, site] of sources(e, cx, new Set())) {
    const c = ctorName(view.typedPayloadCtorOfExpr(x))
    if (c) { out.add(c); continue }
    // a sample buffer of either float width (summary/kind.js TYPED_FLOAT)
    const pair = view.typedCtorsOfExpr?.(x)
    if (pair) { for (const n of pair) out.add(n); continue }
    // a call of one of several functions: what each returns
    const called = view.callResultCtors(x)
    if (called) { for (const r of called) { const n = ctorName(r); if (n) out.add(n) } continue }
    const f = site?.callerFunc
    const at = depth < 2 && typeof x === 'string' && f?.sig && f.body && cx.programFacts ? f.sig.params.findIndex(p => p.name === x) : -1
    if (at < 0 || f.rest === x || valuesOf(f.body, x).length) continue
    const sites = cx.programFacts.callSites.filter(cs => cs.callee === f.name && !cs.synthetic)
    ctorsOf(x, { view: ctx.summary.at(f.sig), params: f.sig.params.map(p => p.name), rest: f.rest, sites, func: f, body: f.body, programFacts: cx.programFacts }, out, depth + 1)
  }
}

// The view a call site's arguments read in: its function's, or the innermost
// closure's around it (`(inputs, outputs) => { … kernel([out[0], out[1]]) }`).
const scopes = new WeakMap()
const callerView = (site) => {
  const f = site.callerFunc
  if (!f?.body || !f.sig) return null
  let m = scopes.get(f)
  if (!m) {
    scopes.set(f, m = new Map())
    const walk = (n, scope) => {
      if (!Array.isArray(n)) return
      if (n[0] === '=>') { walk(n[2], n[1]); return }
      if (n[0] === '()') m.set(n, scope)
      for (let i = 1; i < n.length; i++) walk(n[i], scope)
    }
    walk(f.body, null)
  }
  const scope = m.get(site.node)
  return ctx.summary.at(scope ?? f.sig)
}

/** Where the value of `e` comes from, as expressions and the views that read them. */
const sources = (e, cx, seen) => {
  const { view, params, rest, sites, func } = cx
  const bySites = (f) => sites.flatMap(site => {
    const cv = callerView(site)
    const a = cv && f(site.argList)
    return a == null ? [] : [[cv, a, site]]
  })
  if (Array.isArray(e) && e[0] === '?:') return [...sources(e[2], cx, seen), ...sources(e[3], cx, seen)]
  if (Array.isArray(e) && (e[0] === '||' || e[0] === '??')) return [...sources(e[1], cx, seen), ...sources(e[2], cx, seen)]
  if (typeof e === 'string') {
    const at = params.indexOf(e)
    if (at >= 0 && e !== rest) return bySites(args => args[at])
    if (seen.has(e) || at >= 0) return [[view, e]]
    seen.add(e)
    // a declaration of no value holds undefined: no constructor
    const values = valuesOf(cx.body ?? func.body, e).filter(v => v != null)
    return values.length ? values.flatMap(v => sources(v, cx, seen)) : [[view, e]]
  }
  if (Array.isArray(e) && e[0] === '[]') {
    const k = Array.isArray(e[2]) && e[2][0] == null && Number.isInteger(e[2][1]) ? e[2][1] : null
    if (e[1] === rest && k != null) return bySites(args => args[k])
    // an element of a list literal is the expression written there (`[out[0], out[1]]`)
    return sources(e[1], cx, seen).map(([v, x, s]) => Array.isArray(x) && x[0] === '[' && k != null && k + 1 < x.length &&
      !x.slice(1).some(y => Array.isArray(y) && y[0] === '...') ? [v, x[k + 1], s] : [v, ['[]', x, e[2]], s])
  }
  return [[view, e]]
}

/** Split the loops of one body: a function's, or a closure's with its own view
 *  (`frame`, the body beside the parameter defaults that run before it). */
const splitBody = (func, body, view, params, rest, programFacts, frame, strings) => {
  // what a closure of the frame names, it reads or writes where the copy cannot see
  const captured = closureCensus(frame).mentioned
  const locals = new Set(params)
  collectBindings(body, locals)
  // every loop, outer first: a nest is copied whole under one test
  const loops = []
  walkAst(body, { enter: (node, parent, idx) => {
    if (node[0] === '=>') return false
    if (LOOPS.has(node[0]) && parent) loops.push([node, parent, idx])
  } })
  const done = new Set()
  let rewrote = false, sites = null, lengths = null, carried = null
  // a body past its growth budget versions its kernel loops alone (src/growth.js)
  let size = nodeSize(body)
  for (const [loop, parent, idx] of loops) {
    if (size > SOURCE_FULL && !kernelLoop(loop)) continue
    if (done.has(loop) || parent[idx] !== loop || nodeSize(loop) > MAX_SIZE) continue
    if (some(loop, n => n[0] === '=>' || n[0] === 'label' || n[0] === 'yield' || n[0] === 'await')) continue
    // (a loop under a label is the one its `continue` names: the test would stand there in its place)
    if (parent[0] === 'label') continue
    // a `for`'s own declarations (`for (let x = ch[c], i = 0; …)`) go before the test where it reads one
    // of them (`x instanceof Float32Array`), the copy and the loop sharing them
    const init = loop[0] === 'for' && loop.length === 5 && Array.isArray(loop[1]) && (loop[1][0] === 'let' || loop[1][0] === 'const') ? loop[1] : null
    const bare = init ? ['for', null, loop[2], loop[3], loop[4]] : loop
    const own = new Set(), inner = new Set()
    if (init) collectBindings(init, own)
    collectBindings(bare, inner)
    const writes = writtenIn(bare)
    // a name of several kinds, a typed array among them, and the constructors its values name:
    // one each, or up to three for one of the names (a Float32Array a caller passes, a Float64Array another
    // does) where the loop only reads that name's elements: a loop storing into it is versioned by
    // width after emission (optimize/unswitch.js), one copy per width instead of one per constructor
    const storedInto = (n) => some(bare, m => ASSIGN_OPS.has(m[0]) && Array.isArray(m[1]) && m[1][0] === '[]' && m[1][1] === n)
    const split = [], several = []
    for (const n of strings ? [] : receivers(bare)) {
      if (!(locals.has(n) || own.has(n)) || inner.has(n) || writes.has(n) || captured.has(n) || ctx.funcs.names.has(n)) continue
      const k = view.kindOf(n)
      if (k == null || !hasTag(k, K.TYPED) || (tagOf(core(k)) === K.TYPED && typedAux(k) !== UNKNOWN)) continue
      const ctors = new Set()
      sites ??= programFacts?.callSites.filter(cs => cs.callee === func.name && !cs.synthetic && func.body === body) ?? []
      ctorsOf(n, { view, params, rest, sites, func, body, programFacts }, ctors)
      if (ctors.size === 1) split.push([n, [...ctors][0]])
      else if (ctors.size > 1 && ctors.size <= MAX_CTORS) several.push([n, ctors])
    }
    // A name the loop reads units of (`s.charCodeAt(i)`, `s[i] === ' '`) whose kind holds a string among
    // others: a copy where it is one, over a fresh name of a string's kind, whose form, data and length are
    // then decoded once (abi/string.js) and whose units are read as codes (plan/unit-codes.js). Where a
    // test before the loop already proves it, the copy alone.
    let proven = true
    for (const n of strings ? new Set([...unitReaders(bare), ...textReaders(loop)]) : []) {
      if (!(locals.has(n) || own.has(n)) || inner.has(n) || writes.has(n) || captured.has(n) || ctx.funcs.names.has(n) || isReassigned(frame, n)) continue
      const k = view.kindOf(n)
      if (k == null || !hasTag(k, K.STRING) || (tagOf(k) === K.STRING && !isNullable(k))) continue
      // (an export's parameter read by length and unit alone crosses as the host's string, uncopied: narrow/jsstring-carrier.js)
      if (func.body === body && params.includes(n) && ((carried ??= new Map()).get(n) ?? carried.set(n, jsstringShaped(func, n)).get(n))) continue
      split.push([n, STRING])
      if (reachedAsString(body, loop, n, false) !== true) proven = false
    }
    if (!split.some(([, c]) => c === STRING) || split.some(([, c]) => c !== STRING) || several.length) proven = false
    // The names of several constructors run a copy for each choice of theirs
    // (channels of either width beside a parameter's buffer of either: a copy
    // the vectorizer lifts for each pairing, one width or two) up to MAX_ARMS
    // copies, those of one constructor first; past that, a copy for each
    // constructor they all may hold, a mix of them the loop, each store versioned
    // by width after emission (optimize/unswitch.js). Where they share none, a
    // copy per constructor of one name the loop only reads.
    const choices = several.reduce((acc, [n, cs]) => acc.flatMap(a => [...cs].map(c => [...a, [n, c]])), [[]])
    const common = several.length ? [...several[0][1]].filter(c => several.every(([, cs]) => cs.has(c))) : []
    const reader = several.find(([n]) => !storedInto(n))
    const multi = common.length ? null : reader ? [reader[0], [...reader[1]]] : null
    if (!split.length && !multi && !common.length) continue
    const widths = arm => new Set(arm.map(([, c]) => c)).size
    // a copy per constructor, each under its own test beside the others'; the loop last
    const arms = several.length && choices.length <= MAX_ARMS ? choices.sort((a, b) => widths(a) - widths(b)).map(a => [...split, ...a])
      : common.length ? common.map(c => [...split, ...several.map(([n]) => [n, c])])
      : multi ? multi[1].map(c => [...split, [multi[0], c]]) : [split]
    // (a head declaring none of the names tested stays each copy's own: `for (let i = 0; i < frames; i++)`
    // keeps the counter and the trips a later pass reads off the head, where `for (; i < frames; …)` has none)
    const hoist = init != null && arms.some(arm => arm.some(([n]) => own.has(n)))
    const whole = hoist ? bare : loop, renamed = hoist ? inner : new Set([...inner, ...own])
    let choice = ['{}', [';', whole]]
    for (const arm of arms.reverse()) {
      const fresh = new Map([...arm.map(([n]) => n), ...renamed].map(n => [n, `${n}${T}k${freshId(ctx)}`]))
      // A length of a name the arm holds as a string, declared before the loop (`const n = s.length`) and
      // read in it, is the fresh name's in the copy: the same number, and a string's length there.
      const lens = []
      for (const [n, of] of arm.some(([, c]) => c === STRING) ? (lengths ??= lengthNames(body)) : []) {
        if (!arm.some(([m, c]) => m === of && c === STRING) || fresh.has(n) || !names(whole, n) || isReassigned(frame, n)) continue
        fresh.set(n, `${n}${T}k${freshId(ctx)}`)
        lens.push(['=', fresh.get(n), ['.', fresh.get(of), 'length']])
      }
      const copy = cloneWithSubst(whole, new Map(), fresh)
      const test = arm.map(([n, c]) => c === STRING ? stringTest(n) : ['instanceof', n, c]).reduce((a, b) => ['&&', a, b])
      const held = ['{}', [';', ['const', ...arm.map(([n]) => ['=', fresh.get(n), n]), ...lens], copy]]
      choice = proven ? held : ['if', test, held, choice]
    }
    parent[idx] = hoist ? ['{}', [';', init, choice]] : choice
    size += nodeSize(whole) * arms.length
    walkAst(loop, { enter: (n) => { if (LOOPS.has(n[0])) done.add(n) } })
    rewrote = true
  }
  return rewrote
}

/** `strings`: the copies for a name that holds a string (ahead of the loop forms, which read the scan
 *  the copy leaves); otherwise those for one that holds a typed array. */
export const splitLoopKinds = (programFacts, strings = false) => {
  if (ctx.transform.optimize?.splitLoopKinds === false) return false
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const view = ctx.summary?.at(func.sig)
    if (!view) continue
    let rewrote = splitBody(func, func.body, view, (func.sig?.params ?? []).map(p => p.name), func.rest, programFacts, frameNode(func), strings)
    // a closure's loops, in its own body with its own view
    walkAst(func.body, { enter: (n) => {
      if (n[0] !== '=>') return
      const cv = ctx.summary.at(n[1])
      const ps = extractParams(n[1]).filter(p => typeof p === 'string')
      if (cv && splitBody(func, n[2], cv, ps, null, null, [';', n[1], n[2]], strings)) rewrote = true
    } })
    // rewritten in place: the facts cached for the body describe what it was
    if (rewrote) { invalidateProgramFactsCache(func.body); invalidateBodies([func.body]); changed = true }
  }
  return changed
}
