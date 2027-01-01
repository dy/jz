/**
 * A function's tree as words, and back: how a compile hands functions to another thread and
 * takes them in again (pool.js).
 *
 * A value is one word, its low three bits the kind and the rest its payload: a string's number
 * in a table both ends keep, a small integer, a list's length. A list's items follow it, and the
 * marks it carries (the named properties the emitter and the passes leave on a node), each by
 * its name. A list met before in the same tree is its place there: two places that hold one node
 * hold one at the other end too. A mark that is a function is the emitter's own and read by no
 * pass: it stays behind.
 *
 * @module threads/wire
 */
const STR = 0, INT = 1, LIST = 2, MARKED = 3, BACK = 4, ATOM = 5, BOX = 6
const ATOMS = [null, undefined, true, false]
// what a BOX holds, its payload
const NUM = 0, BIG = 1, SET = 2, MAP = 3, RECORD = 4
const isArr = Array.isArray
const f64 = new Float64Array(1), halves = new Int32Array(f64.buffer)
// (a fact keyed by the node's identity, on its way a mark: no property has such a name)
const LINK = ' link'

/**
 * A writer and the table of its strings, in the order met. `write(tree, links)`: its words, the
 * first the count of lists in it; `links`, a WeakMap, is what is known of a block by its identity
 * (src/ir/control.js). `known(s)`: the table's own string equal to `s`, or undefined.
 */
export const writer = () => {
  const ids = new Map(), strings = []
  let words = new Int32Array(1 << 16), at = 0, met = null, links = null
  const put = (v) => {
    if (at + 4 > words.length) { const more = new Int32Array(words.length * 2); more.set(words); words = more }
    if (typeof v === 'string') {
      let id = ids.get(v)
      if (id === undefined) { id = strings.length; ids.set(v, id); strings.push(v) }
      words[at++] = id << 3 | STR
    } else if (isArr(v)) {
      const place = met.get(v)
      if (place !== undefined) { words[at++] = place << 3 | BACK; return }
      met.set(v, met.size)
      const n = v.length, keys = Object.keys(v), link = links !== null && v[0] === 'block' ? links.get(v) : undefined
      if (keys.length === n && link === undefined) {
        words[at++] = n << 3 | LIST
        for (let i = 0; i < n; i++) put(v[i])
        return
      }
      const marks = at + 1
      let count = 0
      words[at++] = n << 3 | MARKED
      at++
      for (let i = 0; i < n; i++) put(v[i])
      for (let i = n; i < keys.length; i++) if (typeof v[keys[i]] !== 'function') { count++; put(keys[i]); put(v[keys[i]]) }
      if (link !== undefined) { count++; put(LINK); put(link) }
      words[marks] = count
    } else if (typeof v === 'number') {
      if (v >= -(2 ** 28) && v < 2 ** 28 && Number.isInteger(v) && !Object.is(v, -0)) { words[at++] = v << 3 | INT; return }
      f64[0] = v
      words[at++] = NUM << 3 | BOX
      words[at++] = halves[0]
      words[at++] = halves[1]
    } else if (ATOMS.includes(v)) words[at++] = ATOMS.indexOf(v) << 3 | ATOM
    else if (typeof v === 'bigint') { words[at++] = BIG << 3 | BOX; put(String(v)) }
    else if (v instanceof Set) { words[at++] = SET << 3 | BOX; words[at++] = v.size; for (const x of v) put(x) }
    else if (v instanceof Map) { words[at++] = MAP << 3 | BOX; words[at++] = v.size; for (const [k, x] of v) { put(k); put(x) } }
    else if (typeof v === 'object') { const keys = Object.keys(v); words[at++] = RECORD << 3 | BOX; words[at++] = keys.length; for (const k of keys) { put(k); put(v[k]) } }
    else throw new TypeError(`threads: a ${typeof v} has no words`)
  }
  return {
    strings,
    known: (s) => { const id = ids.get(s); return id === undefined ? undefined : strings[id] },
    write: (tree, known = null) => {
      met = new Map(); links = known; at = 1
      put(tree)
      words[0] = met.size
      met = links = null
      return words.slice(0, at)
    },
  }
}

/** A reader over `strings`, the writer's table as far as it has come: `read(words, links)`, the tree. */
export const reader = (strings) => {
  let words = null, at = 0, met = null, count = 0, links = null
  // (a short list is written out: its elements are packed, as the emitter's are)
  const list = (n) => {
    switch (n) {
      case 1: return [get()]
      case 2: return [get(), get()]
      case 3: return [get(), get(), get()]
      case 4: return [get(), get(), get(), get()]
    }
    const out = []
    for (let i = 0; i < n; i++) out.push(get())
    return out
  }
  const get = () => {
    const word = words[at++], p = word >> 3
    switch (word & 7) {
      case STR: return strings[p]
      case INT: return p
      case BACK: return met[p]
      case ATOM: return ATOMS[p]
      case LIST: { const place = count++; return met[place] = list(p) }
      case MARKED: {
        const place = count++, marks = words[at++], out = met[place] = list(p)
        for (let i = 0; i < marks; i++) { const key = get(), v = get(); if (key === LINK) links.set(out, v); else out[key] = v }
        return out
      }
    }
    if (p === NUM) { halves[0] = words[at++]; halves[1] = words[at++]; return f64[0] }
    if (p === BIG) return BigInt(get())
    const n = words[at++], out = p === SET ? new Set() : p === MAP ? new Map() : {}
    for (let i = 0; i < n; i++) { const k = get(); if (p === SET) out.add(k); else if (p === MAP) out.set(k, get()); else out[k] = get() }
    return out
  }
  return (from, into = null) => {
    words = from; at = 1; count = 0; met = new Array(from[0]); links = into
    const tree = get()
    words = met = links = null
    return tree
  }
}
