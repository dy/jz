// The body of a loop as a list of three statements, every value a tree that writes nothing:
//
//   (local.set $x E)    (T.store [offset=k] A E)    (if C (then …) (else …))
//
// The emitter spells one computation many ways: a value teed where it is first read, a block
// of statements that ends in its value, an arm that sets before it answers, a small function
// called. Each is a statement of its own here, in the order the pass evaluates it: what is moved
// ahead of the rest of its statement reads registers and memory and writes locals, and nothing
// it moves past writes one it reads (`seen`). A conditional value whose arms hold no statement
// stays a value. Both arms of an `if` that end in a store to one place store once, after it.
//
// Null where a pass does anything else: a call the lanes do not know, a loop, a branch, a
// global's write.
import { nodeEqual } from '../../ast.js'
import { findBodyStart } from '../../ir.js'
import { inlinePureCallExpr } from './inline-pure.js'
import { LOAD_OPS, PPC_CALL2, STORE_OPS } from './lane-tables.js'
import { isArr } from './node-utils.js'
import { hulled } from './values.js'

// operators a pass of independent iterations may hold: arithmetic, reads, choices
const VALUE = /^(?:(?:i32|i64|f32|f64)\.(?!store|atomic)\w+|global\.get|local\.get|select|memory\.size)$/
const LEAVES = new Set(['br', 'br_if', 'br_table', 'return', 'unreachable', 'throw', 'throw_ref', 'rethrow', 'loop'])
const leaves = (n) => isArr(n) && (LEAVES.has(n[0]) || n.some(leaves))
const resultOf = (fn) => {
  const end = findBodyStart(fn)
  for (let i = 2; i < end; i++) if (isArr(fn[i]) && fn[i][0] === 'result') return fn[i][1]
  return 'f64'
}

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
      if (!isArr(e[i]) || e[i][0] !== 'result' || leaves(e)) return null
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
  const called = (e, list, seen) => {
    const name = e[1]
    // (inside a small function's body, whose arguments are numbers, a Number's coercion is it)
    if (name === '$__to_num' && depth && e.length === 3) {
      const x = e[2]
      return value(isArr(x) && x[0] === 'i64.reinterpret_f64' ? x[1] : x, list, seen)
    }
    if (pure?.has(name) && !PPC_CALL2[name]) {
      if (depth > 7) return null
      const own = [], v = inlinePureCallExpr(e, pure, fresh, own, resultOf(pure.get(name)))
      if (v == null) return null
      for (const [, n, t] of own) types.set(n, t)
      depth++
      const out = value(v, list, seen)
      depth--
      return out
    }
    if (!PPC_CALL2[name] && name !== '$__to_int32') return null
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
      let i = typeof s[1] === 'string' ? 2 : 1
      if (leaves(s)) return false
      if (isArr(s[i]) && s[i][0] === 'result') return statement(['drop', s], list, seen)
      for (; i < s.length; i++) if (!statement(s[i], list, seen)) return false
      return true
    }
    return false
  }
  const out = []
  for (const s of body) if (!statement(s, out, [])) return null
  return out
}

/** The stores both arms end in, each pair to one place, taken out of them: what follows the `if`. The
 *  value of one is evaluated ahead of the store before it then, so none but the first may read memory. */
function together(arms, types, fresh, from) {
  const [a, b] = arms, own = new Set(), tail = []
  const sets = (n) => { if (!isArr(n)) return; if (n[0] === 'local.set') own.add(n[1]); for (const c of n) sets(c) }
  const loads = (n) => isArr(n) && (!!LOAD_OPS[n[0]] || n.some(loads))
  sets(a); sets(b)
  // (an address as it reads outside its arm: a base or an index the arm staged is its definition)
  const outside = (n, arm) => {
    if (!isArr(n)) return n
    if (n[0] !== 'local.get' || !own.has(n[1])) { const out = []; for (const c of n) { const v = outside(c, arm); if (v == null) return null; out.push(v) } if (from.has(n)) from.set(out, from.get(n)); return out }
    const defs = arm.filter(s => isArr(s) && s[0] === 'local.set' && s[1] === n[1])
    return defs.length === 1 && !loads(defs[0][2]) ? outside(defs[0][2], arm) : null
  }
  for (let k = 1; k < a.length && k < b.length; k++) {
    const s = a[a.length - k], t = b[b.length - k], last = s.length - 1
    if (!STORE_OPS[s[0]] || s[0] !== t[0] || t.length !== s.length || (last === 3 && s[1] !== t[1])) break
    const at = outside(s[last - 1], a)
    if (at == null || !nodeEqual(at, outside(t[last - 1], b))) break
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
