// A population of the memory method: programs whose loops make, keep, replace and drop values while
// the module's memory is rewound, released and compacted under them (optimize/arena-rewind.js,
// emit/control-flow.js iterationRelease and logScope, optimize/loop-compact.js, module/core/compact.js,
// module/core/reach.js), each answering what Node answers. A program is a small module: a loop
// function `run`, an export `f(n)` that calls it and reads back what it kept, and an export `g()`
// called after it that allocates before it reads what the module still holds, so what a walk freed
// and an allocation then took reads wrong. Built by choosing, on the dimensions the faults found so
// far varied (test/compact.js: LIVE's `cell` and `dropped`, a logged stub's chain, a value a loop gave
// a module binding):
//   the container: an array, an array of arrays, an object record, a Map, a Set, a string built by
//     concatenation, a Float64Array (numbers only: a control); its elements numbers, arrays, objects,
//     strings, or numbers and arrays mixed;
//   where it is made: at module level, in the caller, in the loop's function before the loop, by a
//     callee; and whether a block is made right after it, so that its first growth moves it and leaves
//     a stub;
//   who holds it while the loop runs: a local of the loop's function, its parameter, the cell of a
//     binding closures share (the loop calling a closure, one that calls another named before it is
//     defined, that other through its cell, or that other handed by a third to `map` as its callback),
//     a module binding, a slot of an older container, or the
//     caller alone (the loop reaches each through a table or a stack and drops the path: delete,
//     overwrite, pop);
//   what a round does: grow it, store a value of the round into it, store it into a record of the
//     round (a chain of rounds), replace the binding (`s = x + s`, `a = a.concat(b)`, `state = { ...state }`),
//     delete or shift, directly, through a callee, nested in a second loop or through a builtin's
//     callback (map, forEach, filter, reduce, sort's comparator, a Map's or Set's forEach, a string's
//     replace with a function), read it back; and beside it, churn
//     (a string carried round to round, an object of the round kept past it) that gives the
//     compactions something to walk;
//   the loop: for, while or for-of, a break or an early return on a round, inside a try/finally, a
//     second loop after it over the same container (as many rounds or three times as many), the
//     function entered through recursion, called once or three times;
//   the answer: what the loop's function reads after the loop through every holder (lengths, elements,
//     keys, a string's length and head), what the caller reads after it, and `g`'s read of what the
//     module keeps (the container stashed in a module binding) after it allocated, keeping what it
//     made in a module binding or not.
// A seed's programs share a module and an instance, called in rounds: every program's `f` with a few
// rounds, every `g`, `f` with tens of thousands where the default slack's compactions run (under the
// stress form, JZ_DEBUG_COMPACT=1, a walk at every chance, a few hundred) on half of them, every `g`
// again: what one program's calls leave in the heap the next one's meet. A seed runs in a worker the
// test stops at a limit, so a hang is a failed assertion (test/_bounded.js). The four faults' shapes
// are the fixed programs below, written in the same grammar.
//
// JZ_MEMORY_SEEDS=<a>-<b> runs those seeds in place of the file's; JZ_MEMORY_PROGRAM=<seed>:<j> runs
// program j of that seed alone, in a module of its own (what a failing seed prints to rerun it).
import test from 'tst'
import { is } from 'tst/assert.js'
import { oracle } from './util.js'
import { bounded } from './_bounded.js'
import { levels, onKernel, stressed } from './_matrix.js'
import { sample, sampled } from './_population.js'

// The default leg's: level 2 (the level test/compact-stress.js runs a file at) and the default; and
// 3, on its own leg.
const LEVELS = levels(2, true, 3)
// A seed's compile and its calls, in the worker, at most this long (a hang fails here).
const LIMIT = 300000
const PROGRAMS = 10
// f's rounds: a few, and tens of thousands where the default slack's walks run (a few hundred under the stress form)
const SMALL = [3, 17, 250], BIG = stressed() ? [400, 900] : [20000, 45000]

// ---- the grammar -----------------------------------------------------------------------------
const CONTAINERS = ['arr', 'arr', 'nest', 'obj', 'map', 'map', 'set', 'str', 'ta']
const HOLDERS = ['local', 'param', 'cell', 'cell', 'module', 'slot', 'caller', 'caller']
// an element of the round (`i` its round), and how the checksum reads one
// (`mix`: numbers, and arrays from a second loop after the first)
const NEW = { num: (i) => i, arr: (i) => `[${i}, 1]`, obj: (i) => `{ v: ${i} }`, str: (i) => `'x' + ${i}`, mix: (i) => i }
const EV = { num: 'e', arr: 'e.length * 7 + e[0]', obj: 'e.v', str: 'e.length * 7 + e.charCodeAt(0)', mix: `(typeof e === 'number' ? e : e.length * 7 + e[0])` }
// a container as made, its elements of kind E
const MAKE = (C, E) => C === 'arr' ? `[${NEW[E](0)}, ${NEW[E](1)}]` : C === 'nest' ? `[[${NEW[E](0)}], [${NEW[E](1)}, ${NEW[E](2)}]]`
  : C === 'obj' ? `{ a: ${NEW[E](0)}, b: ${NEW[E](1)} }` : C === 'map' ? `new Map([[0, ${NEW[E](0)}], [1, ${NEW[E](1)}]])`
  : C === 'set' ? `new Set([${NEW[E](0)}, ${NEW[E](1)}])` : C === 'str' ? `'s0'` : 'new Float64Array(8)'
// the checksum of a container: every element it holds, in its order
const SUM = (C, E) => {
  const ev = EV[E]
  if (C === 'arr') return `(x) => { let h = x.length; for (const e of x) h = (h * 31 + ${ev}) % 1000003; return h }`
  if (C === 'nest') return `(x) => { let h = x.length; for (const a of x) { h = (h * 31 + a.length) % 1000003; for (const e of a) h = (h * 31 + ${ev}) % 1000003 } return h }`
  if (C === 'obj') return `(x) => { let h = 0; for (const k in x) { const e = x[k]; h = (h * 31 + k.length + ${ev}) % 1000003 } return h }`
  if (C === 'map') return `(x) => { let h = x.size; for (const [k, e] of x) h = (h * 31 + k + ${ev}) % 1000003; return h }`
  if (C === 'set') return `(x) => { let h = x.size; for (const e of x) h = (h * 31 + ${ev}) % 1000003; return h }`
  if (C === 'str') return `(x) => { let h = x.length; for (let i = 0; i < x.length && i < 6; i++) h = h * 31 + x.charCodeAt(i); return h % 1000003 + (x.length ? x.charCodeAt(x.length - 1) : 0) }`
  return `(x) => { let h = x.length; for (let i = 0; i < x.length; i++) h = (h * 31 + x[i]) % 1000003; return h }`
}

// A round's operation on the container at `X` (an expression; `rebind` whether it may be assigned),
// `i` the round: the statement, or null where the container has no such operation.
const OP = (op, C, E, X, rebind, i = 'i') => {
  if (!/^\w+$/.test(i)) i = `(${i})`
  const v = NEW[E](i)
  switch (op) {
    case 'grow': return C === 'arr' ? `${X}.push(${v})` : C === 'nest' ? `${X}.push([${v}])` : C === 'obj' ? `${X}['k' + ${i}] = ${v}`
      : C === 'map' ? `${X}.set(${i}, ${v})` : C === 'set' ? `${X}.add(${v})` : C === 'str' ? (rebind ? `${X} += 'w' + ${i}; if (${X}.length > 3000) ${X} = ${X}.slice(-16)` : null) : `${X}[${i} % ${X}.length] = ${i}`
    case 'store': return C === 'arr' ? `if (${X}.length) ${X}[${i} % ${X}.length] = ${v}` : C === 'nest' ? `if (${X}.length) ${X}[${X}.length - 1].push(${v})`
      : C === 'obj' ? `${X}.last = ${v}` : C === 'map' ? `${X}.set(-1, ${v})` : C === 'set' ? `${X}.add(${v})` : C === 'str' ? null : `${X}[0] = ${i} * 2`
    case 'replace': if (!rebind) return null
      return C === 'arr' ? `${X} = ${X}.concat([${v}]); if (${X}.length > 64) ${X} = ${X}.slice(-32)`
        : C === 'nest' ? `${X} = [...${X}, [${v}]]; if (${X}.length > 64) ${X} = ${X}.slice(-32)`
        : C === 'obj' ? `${X} = { ...${X}, last: ${v} }; if (Object.keys(${X}).length > 64) ${X} = { a: ${v} }`
        : C === 'map' ? `${X} = new Map(${X}); ${X}.set(${i}, ${v}); if (${X}.size > 64) ${X} = new Map()`
        : C === 'set' ? `${X} = new Set(${X}); ${X}.add(${v}); if (${X}.size > 64) ${X} = new Set()`
        : C === 'str' ? `${X} = (${i} % 10) + ${X}; if (${X}.length > 3000) ${X} = ${X}.slice(0, 16)`
        : `{ const t = new Float64Array(${X}.length + 1); t.set(${X}); t[${X}.length] = ${i}; ${X} = t.length > 64 ? new Float64Array(8) : t }`
    case 'drop': return C === 'arr' || C === 'nest' ? `if (${X}.length > 40) ${X}.shift()` : C === 'obj' ? `delete ${X}['k' + (${i} - 40)]`
      : C === 'map' ? `${X}.delete(${i} - 40)` : C === 'set' ? `if (${X}.size > 40) ${X}.clear()` : C === 'str' ? (rebind ? `if (${X}.length > 40) ${X} = ${X}.slice(1)` : null) : null
    case 'keep': return `keep = { old: ${X}, prev: keep, n: ${i} }`
    case 'read': return `acc = (acc + SUM_(${X})) % 1000003`
  }
}

// An operation run through a builtin's callback, a closure of the program: `s` its statement, `r` the
// element the builtin hands it (for sort's comparator and replace's function, the round), `i` the round.
const CALLBACK = {
  map: (s) => `[i, i + 1].map((r) => { ${s}; return r }).length`,
  forEach: (s) => `[i].forEach((r) => { ${s} })`,
  filter: (s) => `[i, i + 1].filter((r) => { ${s}; return r % 2 }).length`,
  reduce: (s) => `[i, i + 1].reduce((a, r) => { ${s}; return a + r }, 0)`,
  // (two elements: one call of the comparator in any sort)
  sort: (s) => `[i + 1, i].sort((a, b) => { const r = i; ${s}; return a - b })`,
  mapEach: (s) => `new Map([[i, 1]]).forEach((v, r) => { ${s} })`,
  setEach: (s) => `new Set([i]).forEach((r) => { ${s} })`,
  replace: (s) => `('a' + i).replace('a', () => { const r = i; ${s}; return 'b' })`,
}

// One program's choices, from the stream.
const choose = (rnd) => {
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const C = pick(CONTAINERS)
  const E = C === 'ta' ? 'num' : C === 'str' ? 'str' : pick(['num', 'arr', 'obj', 'str', 'mix'])
  const H = pick(HOLDERS)
  const M = H === 'module' ? 'module' : H === 'param' ? pick(['caller', 'module', 'callee']) : H === 'caller' ? 'caller'
    : H === 'slot' ? pick(['before', 'caller', 'module']) : pick(['before', 'before', 'callee'])
  // (a read walks the whole container: every fiftieth round at most)
  const ops = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => { const op = pick(['grow', 'grow', 'store', 'replace', 'drop', 'keep', 'read'])
    return { op, gate: op === 'read' ? pick([50, 500]) : pick([1, 1, 7, 50, 500]), via: pick(['', '', '', 'callee', 'nested', 'callback']), cb: pick(Object.keys(CALLBACK)) } })
  return {
    C, E, H, M, ops,
    cell: pick(['direct', 'named', 'through', 'callback']), slot: pick(['field', 'index']), path: pick(['delete', 'overwrite', 'pop']), stride: pick([1, 97, 977]), many: pick([2, 8, 40]),
    churn: pick(['', 'string', 'object', 'both', 'both']), loop: pick(['for', 'for', 'while', 'of']), exit: pick(['', '', 'break', 'return']),
    guard: rnd() < 0.25, second: rnd() < 0.25 ? pick(['grow', 'store', 'drop']) : '', depth: pick([0, 0, 1, 2]), calls: pick([1, 1, 3]),
    stash: rnd() < 0.6, small: pick(SMALL), big: rnd() < 0.5 ? pick(BIG) : 0, pad: rnd() < 0.5, times: pick([1, 3]), gkeep: rnd() < 0.6,
  }
}

/** A program of choices `s`, its names numbered `j`: { text, calls }. */
const build = (j, s) => {
  const { C, H, M, E } = s
  const n = (name) => `${name}_${j}`
  const sum = n('sum'), run = n('run'), G = n('G'), K = n('K'), mk = n('mk'), op = n('op'), T = n('T')
  const out = [`const ${sum} = ${SUM(C, E)}`]
  const made = M === 'callee' ? `${mk}()` : MAKE(C, E)
  if (M === 'callee') out.push(`const ${mk} = () => (${MAKE(C, E)})`)
  if (s.stash) out.push(`let ${K} = null`)
  // the container's name in the loop, and whether a round may rebind it
  let X, rebind = true, pre = [], post = []
  if (H === 'module') { out.push(`let ${G} = ${made}`); X = G }
  else if (H === 'param' || H === 'local') X = 'c'
  else if (H === 'cell') X = 'c'
  else if (H === 'slot') { X = s.slot === 'field' ? 'box.c' : 'box[0]' }
  else { X = 'x'; rebind = false }
  if (H === 'slot' && M === 'module') out.push(`const ${G} = ${s.slot === 'field' ? `{ c: ${MAKE(C, E)} }` : `[${MAKE(C, E)}]`}`)
  // a round's statements on X: each op by its gate, through a callee or a nested loop
  const callees = []
  const stmt = ({ op: o, gate, via, cb }, k, Xr = X, rb = rebind) => {
    let body
    if (via === 'callee' && o !== 'replace' && o !== 'keep' && o !== 'read') {
      const inner = OP(o, C, E, 'y', false, 'r')
      if (!inner) return null
      callees.push(`const ${op}${k} = (y, r) => { ${inner}; return 0 }`)
      body = `${op}${k}(${Xr}, i)`
    } else if (via === 'callee' && o === 'replace' && rb) {
      const inner = OP('replace', C, E, 'y', true, 'r')
      callees.push(`const ${op}${k} = (y, r) => { ${inner}; return y }`)
      body = `${Xr} = ${op}${k}(${Xr}, i)`
    } else if (via === 'callback' && o !== 'keep' && o !== 'read') {
      const inner = OP(o, C, E, Xr, rb, 'r')
      if (!inner) return null
      body = CALLBACK[cb](inner)
    } else if (via === 'nested' && (o === 'grow' || o === 'store')) {
      const inner = OP(o, C, E, Xr, rb, 'i * 4 + q')
      if (!inner) return null
      body = `for (let q = 0; q < 3; q++) { ${inner} }`
    } else body = OP(o, C, E, Xr, rb)
    if (!body) return null
    return gate === 1 ? body : `if (i % ${gate} === ${k % gate}) { ${body} }`
  }
  const churn = []
  if (s.churn === 'string' || s.churn === 'both') churn.push(`s = (i % 10) + s; if (s.length > 2000) s = s.slice(0, 8)`)
  if (s.churn === 'object' || s.churn === 'both') churn.push(`tmp = { i, a: [i, 'y' + i] }`)
  const round = [...churn, ...s.ops.map((o, k) => stmt(o, k)).filter(Boolean)]
  // the caller-held containers: reached through a table or a stack, the path dropped as the round uses it
  if (H === 'caller') {
    const use = s.ops.map((o, k) => stmt({ ...o, gate: 1, via: o.via === 'nested' || o.via === 'callback' ? o.via : '' }, k, 'x', false)).filter(Boolean)
    const reach = s.path === 'pop' ? `const x = ${i0(s)} && ${T}.length ? ${T}.pop() : null`
      : `const x = ${T}.get(i)`
    const drop = s.path === 'delete' ? `${T}.delete(i)` : s.path === 'overwrite' ? `${T}.set(i, null)` : ''
    round.splice(churn.length, round.length, `${reach}; if (x) { ${use.join('; ')}${use.length ? '; ' : ''}${drop} }`)
  }
  out.push(...callees)
  // the closures of a cell: the loop calls `add`, which runs the round's container statements
  const cellRound = H === 'cell' ? round.slice(churn.length) : []
  // (through: the loop calls the closure an earlier one named before it was defined, its binding a cell)
  // (callback: the loop calls that closure with an array, which it hands to a builtin's callback,
  // itself, read through its cell: `walk(t)` maps `step` over `t`)
  if (H === 'cell') round.splice(churn.length, round.length, `acc = (acc + ${s.cell === 'through' ? 'step(i)' : s.cell === 'callback' ? 'step([i, i + 1])' : 'add(i)'}) % 1000003`)
  const loopHead = s.loop === 'for' ? 'for (let i = 0; i < n; i++)' : s.loop === 'of' ? 'for (const i of R)' : 'while (i < n)'
  // what the loop's function reads after the loop through every holder it has: statements, no closure
  // (a closure would make every local it reads a cell)
  const padded = s.pad && (H === 'local' || H === 'cell' || (H === 'slot' && M === 'before'))
  const done = `let h = (${H === 'caller' ? '0' : `${sum}(${X})`}${padded ? ' + pad[0]' : ''} + s.length * 3 + (s.length ? s.charCodeAt(0) : 0) + tmp.i + tmp.a.length + acc + fin) % 1000003; let p = keep, d2 = 0; while (p && d2 < 50) { h = (h * 7 + p.n + ${sum}(p.old)) % 1000003; p = p.prev; d2++ } return h`
  const exitAt = s.exit === 'break' ? `if (i === n - 2) break` : s.exit === 'return' ? `if (i === n - 2) { ${done} }` : ''
  const body = [...round, exitAt, s.loop === 'while' ? 'i++' : ''].filter(Boolean).join('; ')
  const loop1 = `${loopHead} { ${body} }`
  const second = s.second ? OP(s.second, C, E === 'mix' ? 'arr' : E, X, rebind) : null
  const loop2 = second && H !== 'caller' && H !== 'cell' ? `for (let i = 0; i < ${s.times === 3 ? '3 * n' : 'n'}; i++) { ${second} }` : ''
  const params = H === 'caller' ? `${T}, n, d` : H === 'param' || (H === 'slot' && M === 'caller') ? 'c, n, d' : 'n, d'
  const args = H === 'caller' ? `${T}, n, ${s.depth}` : H === 'param' || (H === 'slot' && M === 'caller') ? `c, n, ${s.depth}` : `n, ${s.depth}`
  const decl = []
  if (H === 'local' || H === 'cell') decl.push(`let c = ${made}`)
  // (pad: a block made right after the container, so that its first growth moves it and leaves a stub)
  if (padded) decl.push(`const pad = [n]`)
  if (H === 'slot' && M === 'before') decl.push(`const box = ${s.slot === 'field' ? `{ c: ${made} }` : `[${made}]`}`)
  if (H === 'slot' && M === 'caller') decl.push('const box = c')
  if (H === 'slot' && M === 'module') decl.push(`const box = ${G}`)
  if (H === 'cell') {
    const fn = `(i) => { ${cellRound.join('; ')}; return 1 }`
    if (s.cell === 'callback') decl.push('const walk = (t) => t.map(step).length', `const step = (i) => { if (Array.isArray(i)) return walk(i); ${cellRound.join('; ')}; return 1 }`)
    else decl.push(s.cell === 'direct' ? `const add = ${fn}` : `const add = (i) => i < 0 ? 0 : step(i)`, ...(s.cell !== 'direct' ? [`const step = ${fn}`] : []))
  }
  decl.push(`let s = '', tmp = { i: 0, a: [] }, keep = null, acc = 0, fin = 0`)
  if (H === 'cell' && s.cell === 'through') decl.push('acc = add(-1)')
  if (s.loop === 'of') decl.push('const R = []; for (let q = 0; q < n; q++) R.push(q)')
  if (s.loop === 'while') decl.push('let i = 0')
  const loops = s.guard ? `try { ${loop1}; ${loop2} } finally { fin++ }` : `${loop1}; ${loop2}`
  const stashIt = s.stash && H !== 'caller' && H !== 'module' ? `${K} = ${X}; ` : ''
  out.push(`const ${run} = (${params}) => { if (d > 0) return ${run}(${args.replace(/, \d+$/, ', d - 1')}); ${decl.join('; ')}; ${loops}; ${stashIt}${done} }`)
  // the caller: what it makes and holds, the calls, and what it reads after them
  const fpre = [], fread = []
  if (H === 'param' || (H === 'slot' && M === 'caller')) {
    const c0 = M === 'module' ? `${G}` : M === 'callee' ? `${mk}()` : MAKE(C, E)
    if (M === 'module') out.splice(1, 0, `const ${G} = ${MAKE(C, E)}`)
    fpre.push(H === 'slot' ? `const c = ${s.slot === 'field' ? `{ c: ${c0} }` : `[${c0}]`}` : `const c = ${c0}`)
    if (s.pad) { fpre.push('const pad = [n]'); fread.push('pad[0]') }
    fread.push(H === 'slot' ? `${sum}(${s.slot === 'field' ? 'c.c' : 'c[0]'})` : `${sum}(c)`)
  }
  if (H === 'caller') {
    fpre.push(`const hold = []; const ${T} = ${s.path === 'pop' ? '[]' : 'new Map()'}`,
      `for (let q = 0; q < ${s.many}; q++) { const x = ${M === 'callee' ? `${mk}()` : MAKE(C, E)}; hold.push(x); ${s.path === 'pop' ? `${T}.push(x)` : `${T}.set(q * ${s.stride}, x)`} }`)
    fread.push(`hold.reduce((h, x) => (h * 31 + ${sum}(x)) % 1000003, hold.length)`)
    if (s.stash) fread.push(`(${K} = hold[hold.length - 1], 0)`)
  }
  const callRun = s.calls === 1 ? `let r = ${run}(${args})` : `let r = 0; for (let k = 0; k < ${s.calls}; k++) r = (r * 3 + ${run}(${args})) % 1000003`
  out.push(`export const ${n('f')} = (n) => { ${fpre.join('; ')}${fpre.length ? '; ' : ''}${callRun}; return (r${fread.map(e => ` + ${e}`).join('')}) % 1000003 }`)
  const kept = [H === 'module' ? `${sum}(${G})` : '', s.stash ? `(${K} ? ${sum}(${K}) : -1)` : '', H === 'slot' && M === 'module' ? `${sum}(${s.slot === 'field' ? `${G}.c` : `${G}[0]`})` : ''].filter(Boolean)
  // (gkeep: g keeps what it made in a module binding, a store into the module's state, before it reads)
  if (s.gkeep) out.push(`let ${n('J')} = null`)
  out.push(`export const ${n('g')} = () => { const junk = []; for (let q = 0; q < 300; q++) junk.push({ q, w: 'z' + q }); ${s.gkeep ? `${n('J')} = junk; ` : ''}return (junk.length${kept.map(e => ` + ${e}`).join('')}${s.gkeep ? ` + ${n('J')}[299].w.length` : ''}) % 1000003 }`)
  // (the rounds of calls: each program's f with a few rounds, every g, f with many, every g)
  const calls = [[[n('f'), [s.small]]], [[n('g'), []]], s.big ? [[n('f'), [s.big]]] : [], s.big ? [[n('g'), []]] : []]
  return { text: out.join('\n').replace(/SUM_\(/g, `${sum}(`), calls }
}
// (the pop path's gate: a stack popped every `stride` rounds)
const i0 = (s) => s.stride === 1 ? 'true' : `i % ${s.stride} === 0`

/** Seed `seed`'s programs: [{ j, spec, text, calls }]. */
const generate = (seed, count) => {
  let state = (seed * 2654435761) >>> 0 || 1
  const rnd = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296 }
  return Array.from({ length: count }, (_, j) => { const spec = choose(rnd); return { j, spec, ...build(j, spec) } })
}

// ---- the run ---------------------------------------------------------------------------------
/** Programs as one module on one instance, every call in order, against Node's same module and order. */
const check = (label, progs) => {
  if (onKernel()) return
  const src = progs.map(p => p.text).join('\n')
  // round by round: every program's calls of the first round, then of the second...
  const calls = [0, 1, 2, 3].flatMap(r => progs.flatMap(p => p.calls[r].map(c => [...c, p])))
  const node = oracle(src)
  const want = calls.map(([name, args]) => { try { const v = node[name](...args); return Object.is(v, -0) ? '-0' : String(v) } catch (e) { return `throws: ${e?.constructor?.name}` } })
  const bad = []
  for (const optimize of LEVELS) {
    const out = bounded({ src, optimize, runs: [calls.map(([name, args]) => [name, args])] }, LIMIT)
    if (out.hung) { const [, , p] = calls[out.hung[1]]; bad.push(`no answer in ${LIMIT / 1000} s at ${JSON.stringify(optimize)}, at ${calls[out.hung[1]][0]}(${calls[out.hung[1]][1]}), program ${p.j}\n${p.text}`); continue }
    out.results[0].forEach((got, k) => {
      const [name, args, p] = calls[k]
      if (got.startsWith('throws') && want[k].startsWith('throws')) return
      if (got !== want[k]) bad.push(`${label}, program ${p.j} at ${JSON.stringify(optimize)}: ${name}(${args.join(', ')}) ${got} for Node's ${want[k]}\n${p.text}\n  calls: ${p.calls.flat().map(([nm, a]) => `${nm}(${a.join(', ')})`).join(' ')}`)
    })
  }
  is(bad.length, 0, `${label}: ${progs.length} programs, ${calls.length} calls at ${LEVELS.length} levels${bad.length ? `, ${bad.length} differing from Node's; the first:\n` + bad.slice(0, 3).join('\n') : ''}`)
}

// ---- the four faults' shapes, as the grammar writes them ------------------------------------------
// Each a spec `build` takes: what the choices above would draw for it. (test/compact.js holds the
// programs as found; these are their instances here.) Run on the tree before each fix (2026-12-09),
// three differ from Node: the dropped record at d81befac2 (f(60000), default level and 3), the
// stub's chain at 20a246cad (f(100000)), the module binding at ba149360a under the stress form
// (`g`, its read after it kept what it made); each agrees after its fix. The cell's does not, in its
// form with a builtin's callback (`walk` mapping `step` over the round's array) too: at 26e171739 it
// agrees, as did two dozen variants of it, where LIVE's `cell` traps. Of the variants written by
// hand, only those that intern at both levels of a recursion through `map` (a Map's get, a miss
// set to '#' + its size, the value read back, the key the joined results) trap there: interning at
// one level only, `has` in place of `get`, keys of numbers, one level of nesting, a for loop in
// place of `map`, or an array in place of the Map, and the program answers right.
const BASE = { ops: [], cell: 'direct', slot: 'field', path: 'delete', stride: 97, many: 50, churn: '', loop: 'for', exit: '', guard: false,
  second: '', depth: 0, calls: 1, stash: false, small: 7, big: 0, pad: false, times: 1, gkeep: false }
// (rounds where the default slack's walks run; under the stress form a few thousand)
const ROUNDS = stressed() ? 3000 : 60000
const DROPPED = { ...BASE, C: 'obj', E: 'arr', H: 'caller', M: 'caller', ops: [{ op: 'store', gate: 1, via: '' }], churn: 'string', depth: 1, big: ROUNDS }
export const FIXED = [
  // LIVE's `cell`: a Map in the cell of a binding closures share, grown by a closure the loop reaches
  // through one named before it is defined (not the fault's shape: above)
  ['a Map in a closure cell, grown through a closure named before it is defined', [{ ...BASE, C: 'map', E: 'str', H: 'cell', M: 'before', cell: 'callback',
    ops: [{ op: 'grow', gate: 1, via: '' }], churn: 'object', big: ROUNDS }]],
  // LIVE's `dropped`: a value of the round stored into an older record the loop took from a table
  // and deleted from it, the caller alone holding the record
  ['a value of the round stored into a record the loop took from a table and dropped', [DROPPED]],
  // a logged stub's chain: an array the caller made, grown by numbers in one loop and by arrays in a
  // second, a hundred thousand rounds (where the default slack's walks fall)
  ['an array grown by numbers in one loop and by arrays in a second', [{ ...BASE, C: 'arr', E: 'mix', H: 'param', M: 'caller',
    ops: [{ op: 'grow', gate: 1, via: '' }], second: 'grow', times: 3, pad: true, big: stressed() ? 3000 : 100000 }]],
  // a value a loop gave a module binding, read after the next call allocated, in a module whose
  // other loop walks from the escape log
  ['a string a loop gave a module binding, beside a loop that walks from the log', [{ ...BASE, C: 'str', E: 'str', H: 'module', M: 'module',
    ops: [{ op: 'grow', gate: 1, via: '' }], small: 20, gkeep: true }, DROPPED]],
]

const ONE = process.env.JZ_MEMORY_PROGRAM?.match(/^(\d+):(\d+)$/)
const RANGE = process.env.JZ_MEMORY_SEEDS?.match(/^(\d+)-(\d+)$/)
const SEEDS = RANGE ? Array.from({ length: Math.max(0, RANGE[2] - RANGE[1] + 1) }, (_, i) => Number(RANGE[1]) + i) : [1, 2, 3, 4]
if (ONE) {
  const p = generate(Number(ONE[1]), Number(ONE[2]) + 1)[Number(ONE[2])]
  test(`memory population: seed ${ONE[1]}, program ${ONE[2]} alone`, () => check(`seed ${ONE[1]} program ${ONE[2]}`, [p]))
} else {
  if (!RANGE) for (const [name, specs] of FIXED) test(`memory population: ${name}`, () => check(name, specs.map((spec, j) => ({ j, spec, ...build(j, spec) }))))
  for (const seed of SEEDS)
  test(sampled(`memory population: seed ${seed}, ${PROGRAMS} programs whose loops keep, replace and drop what compactions walk, on one instance, against Node`),
    () => check(`seed ${seed}`, sample(generate(seed, PROGRAMS), `seed ${seed}`)))
}

export { generate, build, check }
