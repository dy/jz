// The body of a loop as a list of four statements, every value a tree that writes nothing:
//
//   (local.set $x E)    (T.store [offset=k] A E)    (if C (then …) (else …))    (loop …)
//
// The loop is one inside it, its statements run again and again until one of them, `(exit C)`, finds C
// true: every way out of it stands in its own list. What a branch forward skips (`continue`) is an arm.
//
// The emitter spells one computation many ways: a value teed where it is first read, a block
// of statements that ends in its value, an arm that sets before it answers, a small function
// called. Each is a statement of its own here, in the order the pass evaluates it: what is moved
// ahead of the rest of its statement reads registers and memory and writes locals, and nothing
// it moves past writes one it reads (`seen`). A conditional value whose arms hold no statement
// stays a value. Both arms of an `if` that end in a store to one place store once, after it.
//
// Null where a pass does anything else: a call but of the math runtime, a branch of another shape, a
// global's write.
import { nodeEqual } from '../../ast.js'
import { findBodyStart } from '../../ir.js'
import { mathKernel } from '../effects.js'
import { readsBeforeWrite } from './addr-model.js'
import { LOAD_OPS, PPC_CALL2, STORE_OPS } from './lane-tables.js'
import { isArr, looped } from './node-utils.js'
import { hulled } from './values.js'

// operators a pass of independent iterations may hold: arithmetic, reads, choices
const VALUE = /^(?:(?:i32|i64|f32|f64)\.(?!store|atomic)\w+|global\.get|local\.get|select|memory\.size)$/
const goes = (n, label) => isArr(n) && ((n[0] === 'br' || n[0] === 'br_if') && n[1] === label || n.some(c => goes(c, label)))
const LOCAL = /^local\.(?:get|set|tee)$/

/** The flat statements of `body`. `types`: a local's wasm type, the locals made here added; `fresh`:
 *  the ids of new names; `pure`: the functions a call of one is replaced by its value. `from`: the
 *  accesses of `body` each of the list's stands for. */
export function flatten(body, types, fresh, pure = null, from = new Map()) {
  let depth = 0
  // A value of `e` that writes nothing, its writes appended to `list`; `seen`: the locals the
  // values kept back so far read.
  const value = (e, list, seen) => {
    if (!isArr(e)) return e
    const op = e[0]
    if (op === 'local.get') { seen.push(e[1]); return e }
    if (op === 'local.tee') {
      const at = seen.length, v = value(e[2], list, seen)
      if (v == null) return null
      seen.length = at
      return set(e[1], v, list, seen) ? read(e[1], seen) : null
    }
    if (op === 'block') {
      let i = typeof e[1] === 'string' ? 2 : 1
      if (!isArr(e[i]) || e[i][0] !== 'result') return null
      for (i++; i < e.length - 1; i++) if (!statement(e[i], list, seen)) return null
      return value(e[e.length - 1], list, seen)
    }
    if (op === 'if') return choice(e, list, seen)
    if (op === 'call') return called(e, list, seen)
    if (typeof op !== 'string' || !VALUE.test(op) || STORE_OPS[op]) return null
    const out = [op]
    for (let i = 1; i < e.length; i++) {
      const v = value(e[i], list, seen)
      if (v == null) return null
      out.push(v)
    }
    if (LOAD_OPS[op]) from.set(hulled(e, out), [e])
    return out
  }
  const read = (name, seen) => { seen.push(name); return ['local.get', name] }
  const set = (name, v, list, seen) => {
    if (typeof name !== 'string' || seen.includes(name)) return false
    list.push(['local.set', name, v])
    return true
  }
  const choice = (e, list, seen) => {
    if (e.length !== 5 || !isArr(e[1]) || e[1][0] !== 'result' || !isArr(e[3]) || e[3][0] !== 'then' || !isArr(e[4]) || e[4][0] !== 'else') return null
    const c = value(e[2], list, seen)
    if (c == null) return null
    const arms = [e[3], e[4]].map(a => {
      const own = []
      for (let i = 1; i < a.length - 1; i++) if (!statement(a[i], own, seen)) return null
      const v = a.length > 1 ? value(a[a.length - 1], own, seen) : null
      return v == null ? null : { own, v }
    })
    if (!arms[0] || !arms[1]) return null
    if (!arms[0].own.length && !arms[1].own.length) return ['if', e[1], c, ['then', arms[0].v], ['else', arms[1].v]]
    const name = `$__arm${fresh.next++}`
    types.set(name, e[1][1])
    list.push(['if', c, ...arms.map((a, i) => [i ? 'else' : 'then', ...a.own, ['local.set', name, a.v]])])
    return read(name, seen)
  }
  /** What the pure function `fn` answers for `args`: its statements ahead of the value it ends in, its locals named anew. */
  const answer = (fn, args, list, seen) => {
    const start = findBodyStart(fn), names = new Map(), body = fn.slice(start), end = body.pop()
    let k = 0
    for (const [kind, name, type] of fn.slice(2, start)) {
      if (kind !== 'param' && kind !== 'local') continue
      const own = `$__ia${fresh.next++}`, v = kind === 'param' ? value(args[k++], list, seen) : readsBeforeWrite(fn.slice(start), name) ? [type + '.const', 0] : undefined
      types.set(own, type)
      names.set(name, own)
      if (v === null || v !== undefined && !set(own, v, list, seen)) return null
    }
    const named = (n) => !isArr(n) ? n : hulled(n, names.has(n[1]) && LOCAL.test(n[0]) ? [n[0], names.get(n[1]), ...n.slice(2).map(named)] : n.map(named))
    return k === args.length && body.every(s => statement(named(s), list, seen)) ? value(named(end[0] === 'return' ? end[1] : end), list, seen) : null
  }
  const called = (e, list, seen) => {
    const name = e[1]
    // (inside a small function's body, whose arguments are numbers, a Number's coercion is it)
    if (name === '$__to_num' && depth && e.length === 3) {
      const x = e[2]
      return value(isArr(x) && x[0] === 'i64.reinterpret_f64' ? x[1] : x, list, seen)
    }
    if (pure?.has(name) && !PPC_CALL2[name]) {
      if (depth > 7) return null
      depth++
      const out = answer(pure.get(name), e.slice(2), list, seen)
      depth--
      return out
    }
    if (!PPC_CALL2[name] && name !== '$__to_int32' && !mathKernel(name)) return null
    const out = ['call', name]
    for (let i = 2; i < e.length; i++) {
      const v = value(e[i], list, seen)
      if (v == null) return null
      out.push(v)
    }
    return out
  }
  const statement = (s, list, seen) => {
    if (s === 'drop' || s === 'nop') return true
    if (!isArr(s)) return false
    const op = s[0]
    if (op === 'nop') return true
    if (op === 'local.set') {
      const at = seen.length, v = s.length === 3 ? value(s[2], list, seen) : null
      seen.length = at
      return v != null && set(s[1], v, list, seen)
    }
    if (op === 'drop') {
      const at = seen.length, v = value(s[1], list, seen)
      seen.length = at
      return v != null
    }
    if (STORE_OPS[op]) {
      const at = seen.length, out = [op]
      for (let i = 1; i < s.length; i++) {
        const v = value(s[i], list, seen)
        if (v == null) return false
        out.push(v)
      }
      seen.length = at
      from.set(out, [s])
      list.push(out)
      return true
    }
    if (op === 'if') {
      if (isArr(s[1]) && s[1][0] === 'result') return statement(['drop', s], list, seen)
      const at = seen.length, c = value(s[1], list, seen)
      if (c == null) return false
      seen.length = at
      const arms = [['then'], ['else']]
      for (let k = 2; k < s.length; k++) {
        const a = s[k]
        if (!isArr(a) || (a[0] !== 'then' && a[0] !== 'else')) return false
        for (let i = 1; i < a.length; i++) if (!statement(a[i], arms[a[0] === 'then' ? 0 : 1], seen)) return false
      }
      const tail = together(arms, types, fresh, from)
      if (arms[0].length > 1 || arms[1].length > 1) list.push(['if', c, ...arms])
      for (const t of tail) list.push(t)
      return true
    }
    if (op === 'block') {
      const label = typeof s[1] === 'string' ? s[1] : null, i = label ? 2 : 1
      if (isArr(s[i]) && s[i][0] === 'result') return statement(['drop', s], list, seen)
      const at = label ? s.findIndex(c => isArr(c) && c[0] === 'loop' && goes(c, label)) : -1
      if (at < 0) return forward(s.slice(i), label, list, seen)
      // (what stands past the loop runs where it ends and not where it is left)
      return !s.slice(at + 1).some(isArr) && s.slice(i, at).every(c => statement(c, list, seen)) && inside(s[at], label, list, seen)
    }
    if (op === 'loop') return inside(s, null, list, seen)
    return false
  }
  /** `(if C (then S… (br $label)) [(else E…)])` as `{ c, own, other }`, or null: its first arm leaves for `label`, nothing else of it does. */
  const parting = (s, label) => {
    const then = isArr(s) && s[0] === 'if' && isArr(s[2]) && s[2][0] === 'then' ? s[2] : null, end = then?.[then.length - 1]
    return !isArr(end) || end[0] !== 'br' || end[1] !== label || end.length > 2 ? null : { c: s[1], own: then.slice(1, -1), other: s[3]?.slice(1) ?? [] }
  }
  // (each value of a statement by itself: nothing it reads waits past it)
  const alone = (e, list, seen) => { const at = seen.length, v = value(e, list, seen); seen.length = at; return v }
  /** The statements `items` of the block `label`, what a branch to its end skips in the other arm of its condition. */
  const forward = (items, label, list, seen) => {
    for (let i = 0; i < items.length; i++) {
      const s = items[i], leaves = label && isArr(s) && s[0] === 'br_if' && s[1] === label && s.length === 3 ? { c: s[2], own: [], other: [] } : label && parting(s, label)
      if (label && isArr(s) && s[0] === 'br' && s[1] === label && s.length === 2 && i === items.length - 1) return true
      if (!leaves) { if (!statement(s, list, seen)) return false; continue }
      const c = alone(leaves.c, list, seen), then = ['then'], other = ['else']
      if (c == null || !leaves.own.every(x => statement(x, then, seen)) || !forward([...leaves.other, ...items.slice(i + 1)], label, other, seen)) return false
      const tail = together([then, other], types, fresh, from)
      if (then.length > 1 || other.length > 1) list.push(['if', c, then, other])
      list.push(...tail)
      return true
    }
    return true
  }
  /** The loop `loop`, which a branch to `out` leaves: its trip's statements, one way out at least among them. */
  const inside = (loop, out, list, seen) => {
    const own = ['loop'], label = typeof loop[1] === 'string' ? loop[1] : null
    let ends = false, exits = 0
    const exit = (c) => { const v = alone(c, own, seen); if (v == null) return false; own.push(['exit', v]); exits++; return true }
    for (let i = label ? 2 : 1; i < loop.length; i++) {
      const s = loop[i], last = i === loop.length - 1, op = isArr(s) ? s[0] : s
      if (last && op === 'br' && s[1] === label && s.length === 2) { ends = true; break }
      if (last && op === 'br_if' && s[1] === label && s.length === 3) { ends = exit(['i32.eqz', s[2]]); break }
      if (out && op === 'br_if' && s[1] === out && s.length === 3) { if (!exit(s[2])) return false; continue }
      const by = out && parting(s, out)
      if (!by) { if (!statement(s, own, seen)) return false; continue }
      // (what the passes that leave set as they do, under the condition they leave by)
      const c = alone(by.c, own, seen), name = `$__arm${fresh.next++}`, then = ['then']
      if (c == null || !by.own.every(x => statement(x, then, seen))) return false
      types.set(name, 'i32')
      own.push(['local.set', name, c])
      if (then.length > 1) own.push(['if', ['local.get', name], then, ['else']])
      if (!exit(['local.get', name]) || !by.other.every(x => statement(x, own, seen))) return false
    }
    if (!ends || !exits) return false
    list.push(looped(loop, own))
    return true
  }
  const out = []
  for (const s of body) if (!statement(s, out, [])) return null
  return out
}

/** The stores both arms end in, each pair to one place, taken out of them: what follows the `if`. The
 *  value of one is evaluated ahead of the store before it then, so none but the first may read memory. */
function together(arms, types, fresh, from) {
  const [a, b] = arms, writes = new Map(), tail = []
  const count = (n, k) => {
    if (!isArr(n)) return
    if (n[0] === 'local.set') { const w = writes.get(n[1]) ?? [0, 0]; w[k]++; writes.set(n[1], w) }
    for (const c of n) count(c, k)
  }
  const loads = (n) => isArr(n) && (!!LOAD_OPS[n[0]] || n.some(loads))
  count(a, 0); count(b, 1)
  // An address the `k`-th arm reads at its statement `end`, as it reads after both: a base or an index the arm
  // staged ahead of there, by the one write it makes of it, is what it staged. One written again, in an `if` of
  // the arm's too, or read as it stood before the arm wrote it (`j = j + 1`), is no longer there to read.
  const outside = (n, k, end) => {
    if (!isArr(n)) return n
    if (n[0] === 'local.get' && writes.has(n[1])) {
      if (writes.get(n[1])[k] !== 1) return null
      const at = arms[k].findIndex(s => isArr(s) && s[0] === 'local.set' && s[1] === n[1])
      return at > 0 && at < end && !loads(arms[k][at][2]) ? outside(arms[k][at][2], k, at) : null
    }
    const out = []
    for (const c of n) { const v = outside(c, k, end); if (v == null) return null; out.push(v) }
    if (from.has(n)) from.set(out, from.get(n))
    return out
  }
  for (let k = 1; k < a.length && k < b.length; k++) {
    const s = a[a.length - k], t = b[b.length - k], last = s.length - 1
    if (!STORE_OPS[s[0]] || s[0] !== t[0] || t.length !== s.length || (last === 3 && s[1] !== t[1])) break
    const at = outside(s[last - 1], 0, a.length - k)
    if (at == null || !nodeEqual(at, outside(t[last - 1], 1, b.length - k))) break
    const name = `$__put${fresh.next++}`
    types.set(name, s[0].slice(0, 3))
    a[a.length - k] = ['local.set', name, s[last]]
    b[b.length - k] = ['local.set', name, t[last]]
    const one = [...s.slice(0, last - 1), at, ['local.get', name]]
    from.set(one, [...from.get(s), ...from.get(t)])
    tail.unshift(one)
    if (loads(s[last]) || loads(t[last])) break
  }
  return tail
}
