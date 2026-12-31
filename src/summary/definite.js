/**
 * Definite assignment: the bare declarations of a function body (`let x`)
 * whose every read follows an assignment on every path that reaches it. Such
 * a binding never shows the `undefined` it is declared with, so the summary
 * declares it empty instead of absent and its kind is the join of what is
 * assigned (`let t; if (c) t = a[0]; else t = b[0]; out[0] = t` stores a
 * number, not a number that may be missing).
 *
 * One walk (`assignments`) carries the set of names assigned so far and joins
 * it where paths meet: both arms of a branch must assign; what follows a loop
 * starts from its test come out false and from its breaks, those alone where no
 * test ends it (`for (;;) { … t = c; break }`); a loop's step and the test of a
 * `do` start from the body's end and from each `continue`; a handler starts from
 * what held before the `try`; a labeled block ends with what held at each `break`
 * to it. A closure runs at a time the walk does not know, so a name it mentions
 * must be assigned where the closure is made. The answer may leave out a binding
 * that is always assigned; it never includes one a read can find unassigned. It
 * walks prepared bodies: patterns, `switch` and for-of/in heads are already
 * lowered, a `do` is read as it stands and as src/normalize.js lowers it.
 *
 * A bare `let` assigned before every read declares empty, not absent (`summary/definite.js`), and
 * its local stores nothing where it is declared (compile/emit/dispatch.js): its writes alone type
 * it, so a word a library returns through a scratch array, `W[ 0 ] = U[ 1 ]`, holds in an integer
 * register (int-narrow.js), where the `undefined` it was declared with kept it a Number truncated
 * back at each read (stdlib's `pow`, 0.90x the time); a condition carries what each outcome
 * assigned, a true `&&` and a false `||` having run every operand (`if (a && (r = a[0]) != null &&
 * r !== b)` reads `r` assigned).
 *
 * @module summary/definite
 */
import { MUTATE_OPS, extractParams, literalTruth, siteArgs } from '../ast.js'

const isArr = (x) => Array.isArray(x)
const LOGICAL_ASSIGN = new Set(['||=', '&&=', '??='])
const isLoop = (n) => isArr(n) && (n[0] === 'while' || n[0] === 'do' || n[0] === 'for' && n.length === 5)

// A state is the set of names assigned on every path to where the walk stands; null where no path goes on (every
// name then counts assigned).
const fork = (a) => a === null ? null : new Set(a)
const join = (a, b) => {
  if (a === null) return b
  if (b === null) return a
  const out = new Set()
  for (const x of a) if (b.has(x)) out.add(x)
  return out
}

/** The loop a `do` is lowered to (src/normalize.js), behind the flag declared for it: `let first = true; while (first || c)
 *  { first = false; B }`. Its first round runs whatever `c` is. */
const runsFirst = (decl, loop) => isArr(decl) && decl[0] === 'let' && decl.length === 2 && isArr(decl[1]) && decl[1][0] === '=' && literalTruth(decl[1][2]) === true &&
  isArr(loop) && loop[0] === 'while' && isArr(loop[1]) && loop[1][0] === '||' && loop[1][1] === decl[1][1]

/** `walk(n, a)`: the state past `n` entered in state `a`, which it may write into, of the names in `tracked`. It tells
 *  `read(name, a)` each mention of a name, `made(n, a)` each closure where it is made, `lost(name)` a name it cannot
 *  follow, `left(a)` each return; `call(n, a)`, told each call behind its operands, answers the state past it. */
const assignments = ({ tracked, read, made, lost, call, left = null }) => {
  const jumps = new Map()      // where a break, a continue or a throw goes → the states that went there
  const place = (op, label) => label == null ? op : op + ' ' + label
  // what `run` answers, and the join of the states the jumps to `places` left with
  const landing = (places, run) => {
    const states = [], around = places.map(p => jumps.get(p))
    for (const p of places) jumps.set(p, states)
    const end = run()
    for (let i = 0; i < places.length; i++) if (around[i]) jumps.set(places[i], around[i]); else jumps.delete(places[i])
    let at = null
    for (const s of states) at = join(at, s)
    return [end, at]
  }
  const assign = (t, a) => { if (a !== null && tracked.has(t)) a.add(t); return a }
  const seq = (n, a, from = 1) => { for (let i = from; i < n.length; i++) a = walk(n[i], a); return a }
  // what a condition leaves where it comes out true and where false: the right
  // operand of `&&` runs where the left came out true, of `||` where false, so
  // a true `&&` ran every operand (`if (a && (r = a[0]) != null && r !== b)`
  // reads `r` assigned in its arm and in the operand after it)
  const split = (n, a) => {
    const sure = n == null ? true : literalTruth(n)
    if (sure !== null) return sure ? [a, null] : [null, a]
    const op = isArr(n) ? n[0] : null
    if (op === '!') { const [yes, no] = split(n[1], a); return [no, yes] }
    if (op === '&&') { const [yes, no] = split(n[1], a), [yes2, no2] = split(n[2], yes); return [yes2, join(no, no2)] }
    if (op === '||') { const [yes, no] = split(n[1], a), [yes2, no2] = split(n[2], no); return [join(yes, yes2), no2] }
    a = walk(n, a)
    return [a, fork(a)]
  }
  // `first`: a round runs ahead of the test
  const loop = (n, a, labels, first) => {
    const op = n[0], body = n[op === 'for' ? 4 : op === 'do' ? 1 : 2]
    const test = op !== 'while' ? n[2] : first ? n[1][2] : n[1]
    const places = (kind) => [kind, ...labels.map(l => place(kind, l))]
    if (op === 'for') a = walk(n[1], a)
    for (;;) {
      let next = null
      const [end, broke] = landing(places('break'), () => {
        let yes = fork(a), no = null
        if (!first) { const by = split(test, yes); yes = by[0]; no = by[1] }
        next = join(...landing(places('continue'), () => walk(body, yes)))
        if (op === 'for') next = walk(n[3], next)
        if (first) { const by = split(test, next); next = by[0]; no = by[1] }
        return no
      })
      // a call may take back what was assigned (`call`): a later round then begins with less, and reads that
      const least = join(a, next)
      if (a === null || least.size === a.size) return join(end, broke)
      a = least
    }
  }
  const labeled = (n, a) => {
    const labels = []
    let s = n
    while (isArr(s) && s[0] === 'label') { labels.push(s[1]); s = s[2] }
    if (isLoop(s)) return loop(s, a, labels, s[0] === 'do')
    if (isArr(s) && s[0] === ';' && s.length === 3 && runsFirst(s[1], s[2])) return loop(s[2], walk(s[1], a), labels, true)
    return join(...landing(labels.map(l => place('break', l)), () => walk(s, a)))
  }
  // a handler may begin where any call of the block threw: with what held before it, less what a call took back
  const guarded = (body, a) => {
    const [end, thrown] = landing(['throw'], () => walk(body, fork(a))), from = join(a, thrown)
    raised(from)
    return [end, fork(from)]
  }
  const raised = (a) => { if (a !== null) jumps.get('throw')?.push(fork(a)) }

  const walk = (n, a) => {
    if (typeof n === 'string') { read(n, a); return a }
    if (!isArr(n)) return a
    const op = n[0]
    if (op == null || op === 'str') return a
    if (op === '=>') { made(n, a); return a }
    if (op === '.' || op === '?.') return walk(n[1], a)
    if (op === ':') return walk(n[2], isArr(n[1]) ? walk(n[1], a) : a)
    if (op === ';') {
      for (let i = 1; i < n.length; i++) a = i > 1 && runsFirst(n[i - 1], n[i]) ? loop(n[i], a, [], true) : walk(n[i], a)
      return a
    }
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < n.length; i++) { const d = n[i]; if (isArr(d) && d[0] === '=') a = assign(d[1], walk(d[2], a)) }
      return a
    }
    if (MUTATE_OPS.has(op)) {
      const t = n[1], named = typeof t === 'string'
      if (!named || op !== '=') a = walk(t, a)   // (of a member or an element, its receiver and key)
      if (LOGICAL_ASSIGN.has(op)) { walk(n[2], fork(a)); return a }
      if (n.length > 2) a = walk(n[2], a)
      return named ? assign(t, a) : a
    }
    if (op === '()' || op === '?.()' || op === 'new') {
      // an optional call's arguments may not run: they assign nothing past it
      if (op === '?.()') { a = walk(n[1], a); seq(n, fork(a), 2) } else a = seq(n, a)
      const had = a === null ? 0 : a.size
      a = call(n, a)
      if (a !== null && a.size < had) raised(a)
      return a
    }
    if (op === 'if' || op === '?:' || op === '?') {
      const [yes, no] = split(n[1], a)
      return join(walk(n[2], yes), n[3] == null ? no : walk(n[3], no))
    }
    if (op === '&&' || op === '||') { const [yes, no] = split(n, a); return join(yes, no) }
    if (op === '??' || op === '?.[]') { a = walk(n[1], a); walk(n[2], fork(a)); return a }
    if (isLoop(n)) return loop(n, a, [], op === 'do')
    if (op === 'label') return labeled(n, a)
    if (op === 'return' || op === 'throw') { a = seq(n, a); if (op === 'return' && left !== null) left(a); return null }
    if (op === 'break' || op === 'continue') {
      const to = jumps.get(place(op, n[1]))
      if (a !== null) { if (to) to.push(a); else for (const x of [...tracked]) if (!a.has(x)) lost(x) }
      return null
    }
    if (op === 'catch') { const [end, from] = guarded(n[1], a); return join(end, walk(n[3], from)) }
    if (op === 'finally') {
      // it runs on every way out of the block; past it goes the one that ran to the block's end
      const [end, from] = guarded(n[1], a), had = fork(from), past = walk(n[2], from)
      if (past === null) return null
      for (const x of had) if (!past.has(x)) lost(x)
      return walk(n[2], end)
    }
    return seq(n, a)
  }
  return walk
}

/** The names `body` declares bare and assigns before every read, nested closures' own aside.
 *  For the module's statements: `reach(name, read)` visits the names a function's
 *  frame mentions transitively, since a function named where a
 *  binding is not yet assigned may run from there on, and what it reads is
 *  read there; `later` are the names read once the statements have ended (a
 *  function the host calls), which every path to the end must have assigned.
 *  `clobber` ({ at(call), names }): a call `at` answers true for leaves `names`
 *  unassigned after it, its operands read before: a read past it needs a store
 *  of its own (plan/scratch.js, where a callee may write what the names hold). */
export function definitelyAssigned(body, reach = null, later = null, clobber = null) {
  const bare = new Set()
  const declared = (n) => {
    if (!isArr(n) || n[0] === '=>') return
    if (n[0] === 'let') { for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') bare.add(n[i]) }
    for (let i = 1; i < n.length; i++) declared(n[i])
  }
  declared(body)
  if (!bare.size) return bare

  const read = (name, a) => {
    if (a === null) return
    if (bare.has(name) && !a.has(name)) bare.delete(name)
    if (reach && bare.size) reach(name, x => { if (bare.has(x) && !a.has(x)) bare.delete(x) })
  }
  const mentions = (n, a) => {
    if (typeof n === 'string') read(n, a)
    else if (isArr(n)) for (let i = 1; i < n.length; i++) mentions(n[i], a)
  }
  const end = assignments({
    tracked: bare, read,
    made: (n, a) => { mentions(n[1], a); mentions(n[2], a) },
    lost: (x) => { bare.delete(x) },
    call: (n, a) => { if (clobber && a !== null && clobber.at(n)) for (const x of clobber.names) a.delete(x); return a },
  })(body, new Set())
  if (later && end !== null) for (const x of later) if (bare.has(x) && !end.has(x)) bare.delete(x)
  return bare
}

// The builtin methods and functions that call a function they are handed.
const CALLS_BACK = new Set(['every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap', 'forEach', 'map',
  'reduce', 'reduceRight', 'some', 'sort', 'toSorted', 'replace', 'replaceAll', 'then', 'catch', 'finally', 'from', 'fromAsync',
  'parse', 'stringify', 'groupBy', 'defineProperty', 'defineProperties', 'apply', 'construct'])
const CALLS_BACK_FN = new Set(['Array.from', 'Array.fromAsync', 'JSON.parse', 'JSON.stringify', 'Object.groupBy', 'Map.groupBy',
  'Object.defineProperty', 'Object.defineProperties', 'Reflect.apply', 'Reflect.construct', 'new.Promise', 'new.Proxy'])
// a value no call can run: a literal, or arithmetic, a comparison, a `typeof`
const PRIMITIVE_OPS = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', '~', 'u-', 'u+', '!', 'typeof',
  '<', '<=', '>', '>=', '==', '!=', '===', '!=='])
const primitive = (n) => isArr(n) && (n[0] == null || n[0] === 'str' || n[0] === 'bool' || PRIMITIVE_OPS.has(n[0]))

/** Of the module's bare declarations its statements leave unassigned, those
 *  every read of which still follows an assignment: the code that reads one
 *  runs only after a function that assigns it (a parser's `let idx, cur`,
 *  which `parse` assigns before it calls anything that reads them).
 *
 *  The module's statements run first, with every declaration unassigned, and
 *  so do `entries` (what the host or emitted code may call at any time: the
 *  exports, accessors, class members, dispatchers). A function runs where it
 *  is called by name, a closure literal where it is called in place, either
 *  where it is handed to a builtin that calls back; a call returns with what
 *  its callee assigns on every path. Any other closure runs only through a
 *  call of a value, which the walk does not follow: where a declaration may
 *  still be unassigned, a call through a binding (`isBinding`) or an unnamed
 *  value proves none. One through a member (`parse.space()`) runs what the
 *  program keeps under the name (`kept`, name → the functions and closures); that
 *  it runs nothing else is the caller's to check, once it knows what the member
 *  holds: `onMember(callee, scope, names)` hears each, and the declarations that
 *  may be unassigned there. A builtin or the host runs only what it is handed:
 *  the caller proves the host holds no function of the program and the language
 *  calls none on its own (a conversion, an iteration). `funcs` maps a function's
 *  name to `{ body, defaults }`. Answers the names, and what each function and
 *  closure was entered with unassigned. */
export function assignedByCalls({ tops, funcs, candidates, entries, isBinding, kept, onMember }) {
  const failed = new Set()
  let cur = null   // the function or closure walked, null for the module's statements
  const entered = new Map()   // function or closure → the candidates that may be unassigned as it is entered
  const work = []
  const enter = (fn, unassigned) => {
    let u = entered.get(fn), grew = false
    if (!u) entered.set(fn, u = new Set())
    for (const x of unassigned) if (!failed.has(x) && !u.has(x)) { u.add(x); grew = true }
    if (grew) work.push(fn)
  }
  const unassignedAt = (a) => { const s = new Set(); if (a !== null) for (const x of candidates) if (!a.has(x) && !failed.has(x)) s.add(x); return s }
  const fail = (a) => { for (const x of unassignedAt(a)) failed.add(x) }

  // What a function assigns on every path to its return: its walk, hearing nothing, from an entry
  // with nothing assigned. A recursive call assigns nothing.
  const assigns = new Map()
  let returned = null
  const assignsOf = (name) => {
    if (assigns.has(name)) return assigns.get(name)
    const around = returned
    assigns.set(name, NOTHING); returned = null
    const end = quiet(funcs.get(name).body, new Set()), out = join(end, returned) ?? NOTHING
    assigns.set(name, out); returned = around
    return out
  }
  const past = (name, a) => { if (a !== null) for (const x of assignsOf(name)) a.add(x); return a }
  const own = (callee) => typeof callee === 'string' && funcs.has(callee)
  const nothing = () => {}
  const quiet = assignments({ tracked: candidates, read: nothing, made: nothing, lost: nothing, call: (n, a) => own(n[1]) ? past(n[1], a) : a, left: (a) => { returned = join(returned, a) } })

  // A function a call may run: a closure literal or a function's name runs
  // where it is handed; any other value may be a function the walk cannot name.
  const runs = (fn, u) => {
    if (isArr(fn) && fn[0] === '=>' || own(fn)) enter(fn, u)
    else if (!(isArr(fn) && (fn[0] == null || fn[0] === 'str'))) return false
    return true
  }
  const call = (n, a) => {
    const callee = n[1]
    // a constructor prepare left unnamed (`new (f())()`) may be any function
    if (n[0] === 'new') { fail(a); return a }
    // a function of the program, its walk deciding what it does with a function it is handed
    if (own(callee)) { enter(callee, unassignedAt(a)); return past(callee, a) }
    const u = unassignedAt(a)
    if (!u.size) return a
    if (isArr(callee) && callee[0] === '=>') { enter(callee, u); return a }
    const member = isArr(callee) && (callee[0] === '.' || callee[0] === '?.') && typeof callee[2] === 'string' ? callee[2] : null
    if (member != null) {
      for (const fn of kept.get(member) ?? []) runs(fn, u)
      // `f.call(…)`, `f.apply(…)` run `f`
      if (member !== 'call' && member !== 'apply' || kept.has(member)) onMember(callee, cur, u)
      else if (!runs(callee[1], u)) { fail(a); return a }
    }
    else if (typeof callee !== 'string' || isBinding(callee)) { fail(a); return a }
    // a builtin that calls back what it is handed (`xs.forEach(f)`, `Array.from(xs, f)`); the host,
    // which may keep what it is handed, holds no function of the program (the caller's proof)
    if (member != null ? CALLS_BACK.has(member) : CALLS_BACK_FN.has(callee))
      for (const arg of siteArgs(n)) if (!runs(arg, u) && !primitive(arg)) { fail(a); return a }
    return a
  }
  // (a closure made here runs where a call reaches it)
  const heard = assignments({ tracked: candidates, made: nothing, lost: (x) => { failed.add(x) }, call, read: (name, a) => { if (a !== null && candidates.has(name) && !a.has(name)) failed.add(name) } })

  // the module's statements run first, once, with every candidate unassigned
  heard([';', ...tops], new Set())
  for (const fn of entries) if (isArr(fn) || funcs.has(fn)) enter(fn, candidates)
  while (work.length) {
    const fn = work.pop(), u = entered.get(fn)
    cur = fn
    let a = new Set()
    for (const x of candidates) if (!u.has(x)) a.add(x)
    // parameter defaults run as the function is entered
    if (typeof fn === 'string') {
      const f = funcs.get(fn)
      for (const d of Object.values(f.defaults ?? {})) a = heard(d, a)
      heard(f.body, a)
    } else {
      for (const p of extractParams(fn[1])) if (isArr(p) && p[0] === '=') a = heard(p[2], a)
      heard(fn[2], a)
    }
  }
  const proven = new Set()
  for (const x of candidates) if (!failed.has(x)) proven.add(x)
  return { proven, entered }
}
const NOTHING = new Set()
