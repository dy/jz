/**
 * A binding that holds one value after another, none of them read once the next is there, is a binding for each:
 *
 *   var i, t                                    var i, t
 *   for (i = 0; i < n; i++) q[i] = p[i]         for (let i1 = 0; i1 < n; i1++) q[i1] = p[i1]
 *   if (k > 2) {                           →    if (k > 2) {
 *     i = 1; t = q[i]; …                          let i2 = 1; let t1 = q[i2]; …
 *   }                                           }
 *
 * A function written with its variables at its top, as JavaScript was for twenty years and as minifiers write it still,
 * counts three loops with one `i` and swaps through one `t`. Every stage after this one knows a binding by one kind, one
 * range and one register: a counter that is a word in each loop was a Number in all of them, since one loop's end or one
 * swap's element was, and the `undefined` it is declared with was a value of each.
 *
 * Which values are apart is a question of liveness, asked backwards over the prepared tree. An assignment that stands as
 * a statement of a list nested in the body (an arm's, a loop's) starts a binding of its own where the name is read by
 * nothing the list leaves to: not past its end (for a loop's body, by its next round), not where a `break`, a `continue`
 * or a `return` in it goes, not in a handler or a `finally` of a `try` around it. Whatever the list reads of the name
 * from there on is then what it wrote from there on. So is the start of a `for` whose counter is read nowhere past the
 * loop. The function's own list is split by split-bindings.js, which reads no liveness: nothing follows it.
 *
 * A name a closure mentions is one cell its calls share, and stays whole. So does a name the compiler made, which serves
 * one thing already: the `null` a `for (x of xs)` declares its iterator's answer with says, where no value of the program
 * has a `next` to call, that the loop over an iterator is none of its ways. It is a normal form of the source, as
 * split-bindings.js's is, and not a level's.
 *
 * @module prepare/split-lives
 */
import { T, MUTATE_OPS, noted, copyNode, isBlockBody, extractParams, classifyParam, PARAM_KIND, PARAM_NAME, PARAM_DEFAULT, PARAM_PATTERN } from '../ast.js'
import { census, rename, splitReassigned } from './split-bindings.js'

const isArr = Array.isArray
const WORD = 31          // names a walk carries, a bit each
const WALKS = 8          // walks of one body at most: of more names, the first
const LOOPS = new Set(['for', 'while', 'do'])
// a construct whose ways out this walk does not know (prepare leaves none of them)
const UNKNOWN = new Set(['switch', 'for-in', 'for-of', 'with', 'try'])

// (a name that opens with a private-use mark: jzify/names.js, ast.js)
const isMade = (x) => { const c = x.charCodeAt(0); return c >= 0xE000 && c <= 0xF8FF }
const isSet = (s) => isArr(s) && s[0] === '=' && s.length === 3 && typeof s[1] === 'string'
/** The assignments a `for` starts with, null where it starts with anything else. */
const starts = (n) => n[0] !== 'for' || n.length !== 5 ? null : isSet(n[1]) ? [n[1]]
  : isArr(n[1]) && n[1][0] === ',' && n[1].length > 1 && n[1].every((s, i) => i === 0 || isSet(s)) && new Set(n[1].map((s) => s[1])).size === n[1].length ? n[1].slice(1) : null

/** What is live where each list and each `for` of `body` is left: node → the bits of `bits` (name → bit). */
const livePast = (body, bits) => {
  const past = new Map(), frames = []       // the lists and loops around the walk, each what is live where a jump leaves it
  const heads = new Map()                   // a loop → what its rounds started with when it was last walked
  const places = new Map()                  // where a jump goes → { live, cut: the frames it stays in, via: the place behind a `finally` }
  let thrown = 0, known = true
  const bit = (x) => bits.get(x) ?? 0
  const framed = (n, out, run) => {
    frames.push(thrown)
    const at = run()
    past.set(n, (past.get(n) ?? 0) | out | frames.pop())
    return at
  }
  const jump = (to) => {
    const live = to ? to.live : 0
    for (let top = frames.length, p = to ?? { live: 0, cut: 0, via: null }; p; p = p.via) { for (let i = p.cut; i < top; i++) frames[i] |= p.live; top = Math.min(top, p.cut) }
    return live | thrown
  }
  const landing = (names, live, run) => {
    const around = names.map((p) => places.get(p))
    for (const p of names) places.set(p, { live, cut: frames.length, via: null })
    const at = run()
    names.forEach((p, i) => { if (around[i]) places.set(p, around[i]); else places.delete(p) })
    return at
  }
  const back = (n, out, from = 1) => { for (let i = n.length - 1; i >= from; i--) out = walk(n[i], out); return out }
  const loop = (n, out, labels) => {
    const op = n[0], body = n[op === 'for' ? 4 : op === 'do' ? 1 : 2], test = op === 'while' ? n[1] : n[2]
    const to = (kind) => [kind, ...labels.map((l) => kind + ' ' + l)]
    const run = () => landing(to('break'), out, () => {
      // (what a round starts with, until it grows no more: from what it was when the loop around this one was walked
      // for its last round, which asked for no more than this round does)
      for (let head = heads.get(n) ?? 0; ;) {
        const next = op === 'for' ? walk(n[3], head) : head
        const round = landing(to('continue'), next, () => walk(body, next))
        const at = walk(test, round | out)
        if ((at | head) === head) return op === 'do' ? round : head
        heads.set(n, head |= at)
      }
    })
    return op === 'for' ? walk(n[1], framed(n, out, run)) : run()
  }
  const walk = (n, out) => {
    if (typeof n === 'string') return out | bit(n)
    if (!isArr(n)) return out
    const op = n[0]
    if (op == null || op === 'str' || op === '=>') return out
    if (UNKNOWN.has(op)) { known = false; return out }
    if (op === '.' || op === '?.') return walk(n[1], out)
    if (op === ':') return isArr(n[1]) ? walk(n[1], walk(n[2], out)) : walk(n[2], out)
    if (op === ';') return framed(n, out, () => back(n, out))
    if (op === 'let' || op === 'const') {
      for (let i = n.length - 1; i >= 1; i--) { const d = n[i]; out = isArr(d) && d[0] === '=' ? walk(d[2], out & ~bit(d[1]) | thrown) : typeof d === 'string' ? out & ~bit(d) | thrown : walk(d, out) }
      return out
    }
    if (op === '=' && typeof n[1] === 'string') return walk(n[2], out & ~bit(n[1]) | thrown)
    if (MUTATE_OPS.has(op) && typeof n[1] === 'string') return (n.length > 2 ? walk(n[2], out) : 0) | out | bit(n[1])
    if (op === 'if' || op === '?:' || op === '?') return walk(n[1], walk(n[2], out) | (n[3] == null ? out : walk(n[3], out)))
    if (op === '&&' || op === '||' || op === '??' || op === '?.[]') return walk(n[1], out | walk(n[2], out))
    if (op === '?.()') return walk(n[1], out | back(n, out, 2))
    if (LOOPS.has(op)) return loop(n, out, [])
    if (op === 'label') {
      const labels = []
      let s = n
      while (isArr(s) && s[0] === 'label') { labels.push(s[1]); s = s[2] }
      return landing(labels.map((l) => 'break ' + l), out, () => isArr(s) && LOOPS.has(s[0]) ? loop(s, out, labels) : walk(s, out))
    }
    if (op === 'break' || op === 'continue') {
      const to = places.get(n[1] == null ? op : op + ' ' + n[1])
      if (!to) known = false
      return jump(to)
    }
    if (op === 'return') return back(n, jump(places.get('return')))
    if (op === 'throw') return back(n, thrown)
    if (op === 'catch') {
      const handler = walk(n[3], out), around = thrown
      thrown = handler | around
      const at = walk(n[1], out | thrown)
      thrown = around
      return at | handler
    }
    if (op === 'finally') {
      // it runs on every way out of the block, each then going on where it went
      const around = thrown, was = new Map(places)
      let all = out | around
      for (const p of was.values()) all |= p.live
      const last = walk(n[2], all)
      for (const [p, to] of was) places.set(p, { live: last, cut: frames.length, via: to })
      if (!was.has('return')) places.set('return', { live: last, cut: frames.length, via: null })
      thrown = last
      const at = walk(n[1], last)
      thrown = around
      places.clear()
      for (const [p, to] of was) places.set(p, to)
      return at | last
    }
    return back(n, out)
  }
  walk(body, 0)
  return known ? past : null
}

/** The body of `fn` with each value of a name that is apart from the name's others a binding of its own; the body itself where none is. */
const splitLives = (fn) => {
  const body = fn.body
  if (!isBlockBody(body) || !isArr(body[1])) return body
  // The names a nested list or a `for` assigns whole, and how many values each takes.
  const values = new Map(), nested = new Set(), params = new Set()
  const took = (x) => values.set(x, (values.get(x) ?? 0) + 1)
  const scan = (n) => {
    if (!isArr(n) || n[0] === '=>' || n[0] === 'str') return
    if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) { const d = n[i]; if (isArr(d)) { if (typeof d[1] === 'string') took(d[1]); scan(d[2]) } }
    else {
      if (isSet(n)) took(n[1])
      if (n[0] === ';' && n !== body[1]) for (let i = 1; i < n.length; i++) if (isSet(n[i])) nested.add(n[i][1])
      for (const s of starts(n) ?? []) nested.add(s[1])
      for (let i = 1; i < n.length; i++) scan(n[i])
    }
  }
  scan(body)
  if (!nested.size) return body
  const own = new Set(), captured = new Set()
  for (const p of fn.sig.params) if (p.name !== fn.rest) { own.add(p.name); params.add(p.name); took(p.name) }
  census(body, own, captured, false)
  if (fn.defaults) for (const d of Object.values(fn.defaults)) census(d, new Set(), captured, false)
  const names = [...nested].filter((x) => own.has(x) && !captured.has(x) && !isMade(x) && values.get(x) > 1).slice(0, WORD * WALKS)
  // The assignments that start a value apart: the list or the `for` they stand in → their names.
  const apart = new Map()
  for (let from = 0; from < names.length; from += WORD) {
    const bits = new Map(names.slice(from, from + WORD).map((x, i) => [x, 1 << i])), past = livePast(body, bits)
    if (past === null) return body
    for (const [n, live] of past) {
      if (n === body[1]) continue
      const free = (s) => isSet(s) && bits.has(s[1]) && (live & bits.get(s[1])) === 0
      const at = (n[0] === ';' ? n.slice(1) : starts(n) ?? []).filter(free).map((s) => s[1])
      if (at.length) { const had = apart.get(n); if (had) for (const x of at) had.add(x); else apart.set(n, new Set(at)) }
    }
  }
  if (!apart.size) return body
  let serial = 0
  // `s`, an assignment of `x` (its source name), as the declaration of the value it starts; `names` takes the value's name.
  const start = (s, x, names) => {
    const next = `${x}${T}v${serial++}`
    if (params.has(x)) { if (!fn.paramWrites) fn.paramWrites = new Map(); const w = fn.paramWrites.get(x); if (w) w.push(s[2]); else fn.paramWrites.set(x, [s[2]]) }
    names.set(s[1], next)
    return noted(s, ['=', next, s[2]])
  }
  const named = (n, names) => names.size ? rename(n, names) : n
  // `from`: the node of the source tree that `n`, which may have been renamed, stands for
  const walk = (n, from) => {
    if (!isArr(n) || n[0] === '=>' || n[0] === 'str') return n
    const split = apart.get(from), names = new Map()
    let out = n
    const put = (i, c) => { if (c !== n[i]) { if (out === n) out = copyNode(n); out[i] = c } }
    if (split && n[0] === ';') {
      for (let i = 1; i < n.length; i++) {
        const s = named(n[i], names)
        put(i, isSet(from[i]) && split.has(from[i][1]) ? noted(s, ['let', start([s[0], s[1], walk(s[2], from[i][2])], from[i][1], names)]) : walk(s, from[i]))
      }
      return out
    }
    const first = split ? starts(from) : null
    if (first && first.every((s) => split.has(s[1]))) {
      const decls = (isSet(n[1]) ? [n[1]] : n[1].slice(1)).map((s, i) => start(named(s, names), first[i][1], names))
      put(1, noted(n[1], ['let', ...decls]))
      for (let i = 2; i < 5; i++) put(i, walk(named(n[i], names), from[i]))
      return out
    }
    for (let i = 1; i < n.length; i++) put(i, walk(n[i], from[i]))
    return out
  }
  return walk(body, body)
}

/** `fn` with its names split both ways, by their lives and by its own list, the closures in it first. */
export const splitNames = (fn) => {
  splitClosures(fn.body)
  fn.body = splitLives(fn)
  fn.body = splitReassigned(fn)
}
/**
 * The closures of `node` split in place as a function is: a closure's own list runs once a call, top to bottom, and what
 * a closure inside it names is a cell (`(p) => { p |= 0; … }` in a table of handlers: a word from there on, whatever the
 * table's callers pass).
 */
export const splitClosures = (node) => {
  if (!isArr(node) || node[0] === 'str') return
  if (node[0] !== '=>') { for (let i = 1; i < node.length; i++) splitClosures(node[i]); return }
  const params = [], defaults = []
  let rest = null
  for (const p of extractParams(node[1])) {
    const c = classifyParam(p)
    if (c[PARAM_KIND] === 'rest') rest = c[PARAM_NAME]
    if (typeof c[PARAM_NAME] === 'string') params.push({ name: c[PARAM_NAME] })
    for (const d of [c[PARAM_DEFAULT], c[PARAM_PATTERN]]) if (d != null) { defaults.push(d); splitClosures(d) }
  }
  const fn = { body: node[2], sig: { params }, defaults, rest }
  splitNames(fn)
  node[2] = fn.body
}
