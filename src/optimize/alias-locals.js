// Locals written together.
//
// A local that may hold a missing value keeps its number beside it
// (compile/num-shadow.js): `i` and the ToNumber of `i`, written at each
// definition of `i`. A copy of a loop reads no missing value
// (optimize/specialize.js), so there the two are one number written twice:
// two registers, two tests at the head of a round, two conversions where the
// copy starts and ends. The same holds of `x = y = e`, and of any two locals
// the program happens to write as one.
//
// Two locals of one type, neither a parameter, are one local where every
// write of either is a write of both, of one value:
//
//   (local.set $b (local.tee $a V))            one value, written to both
//   (local.set $a X) … (local.set $b Y)        in one run of statements, where
//                                               Y is X: the read of `a`, the
//                                               read of a local X is teed
//                                               through, or X again, with
//                                               nothing between that reads
//                                               `b` or writes what Y reads
//
// `X again` is read with the pairs themselves taken for equal, and a pair with
// a write no such reading makes a write of both is dropped until none is (as
// congruent values are found: Alpern, Wegman and Zadeck, "Detecting equality
// of variables in programs", POPL 1988). Both start at zero, so the two are
// equal wherever either is read: outside such a run, and in X, which reads
// them before it writes. A write stands in one run of a pair alone, so the one
// that ends a run starts no other: over `a + 1, b + 1, a + 1, b + 1` the third
// is no second writing of the second. The second write of each run goes with
// its local.
//
// @module optimize/alias-locals

const isArr = Array.isArray
// The operators that compute a value of their operands alone: none traps, reads memory or writes anything.
const PLAIN = new Set(['local.get', 'global.get', 'select'])
for (const t of ['i32', 'i64']) for (const op of ['const', 'add', 'sub', 'mul', 'and', 'or', 'xor', 'shl', 'shr_s', 'shr_u', 'rotl', 'rotr', 'eq', 'ne', 'eqz', 'lt_s', 'lt_u', 'le_s', 'le_u', 'gt_s', 'gt_u', 'ge_s', 'ge_u', 'clz', 'ctz', 'popcnt', 'trunc_sat_f64_s', 'trunc_sat_f64_u', 'trunc_sat_f32_s', 'trunc_sat_f32_u', 'extend8_s', 'extend16_s']) PLAIN.add(t + '.' + op)
for (const t of ['f32', 'f64']) for (const op of ['const', 'add', 'sub', 'mul', 'div', 'eq', 'ne', 'lt', 'le', 'gt', 'ge', 'neg', 'abs', 'sqrt', 'ceil', 'floor', 'trunc', 'nearest', 'min', 'max', 'copysign', 'convert_i32_s', 'convert_i32_u', 'convert_i64_s', 'convert_i64_u']) PLAIN.add(t + '.' + op)
for (const op of ['i32.wrap_i64', 'i64.extend_i32_s', 'i64.extend_i32_u', 'i64.extend32_s', 'i32.reinterpret_f32', 'i64.reinterpret_f64', 'f32.reinterpret_i32', 'f64.reinterpret_i64', 'f64.promote_f32', 'f32.demote_f64']) PLAIN.add(op)
const plain = n => !isArr(n) || PLAIN.has(n[0]) && n.every(plain)
const isWrite = n => isArr(n) && (n[0] === 'local.set' || n[0] === 'local.tee')
const getsOf = (n, out) => { if (!isArr(n)) return out; if (n[0] === 'local.get') out.add(n[1]); else for (let i = 1; i < n.length; i++) getsOf(n[i], out); return out }
// (a local read by its index names no one of these)
const named = n => !isArr(n) || ((n[0] !== 'local.get' && !isWrite(n)) || typeof n[1] === 'string') && n.every(named)

/** Merge the locals of `fn` that are written together; `assume`, the entry
 *  facts of the copies by local (specialize.js), follows the names. Returns
 *  whether anything changed. */
export function mergeAliases(fn, assume = null) {
  if (!isArr(fn) || fn[0] !== 'func') return false
  let bodyStart = 2
  const types = new Map()
  for (; bodyStart < fn.length; bodyStart++) {
    const d = fn[bodyStart]
    if (!isArr(d) || (d[0] !== 'param' && d[0] !== 'local' && d[0] !== 'result' && d[0] !== 'export' && d[0] !== 'type')) break
    if (d[0] === 'local' && typeof d[1] === 'string' && d.length === 3) types.set(d[1], d[2])
  }
  if (types.size < 2) return false
  for (let i = bodyStart; i < fn.length; i++) if (!named(fn[i])) return false

  // Each local's writes, and the pairs written together: 'a b' (in the order
  // declared) → { a, b, joint, ends }, `joint` the ways two of their writes may be
  // a write of both: { first, second, x, y, stmt }, the values to read as one
  // another's where the second is the first's again, and whether the second
  // is a statement of a run; `ends`, those second statements.
  const writes = new Map(), pairs = new Map()
  const order = new Map([...types.keys()].map((name, k) => [name, k]))
  const keyOf = (a, b) => order.get(a) < order.get(b) ? a + ' ' + b : b + ' ' + a
  const pairOf = (a, b) => {
    if (a === b || !types.has(a) || !types.has(b) || types.get(a) !== types.get(b)) return null
    const key = keyOf(a, b)
    return pairs.get(key) ?? pairs.set(key, { a, b, joint: [], ends: new Set() }).get(key)
  }
  const run = (list, from) => {
    for (let p = from; p < list.length; p++) {
      const s = list[p]
      if (!isArr(s) || s[0] !== 'local.set' || s.length !== 3 || !types.has(s[1])) continue
      const a = s[1], x = s[2], teed = new Set()
      for (let v = x; isArr(v) && v[0] === 'local.tee' && v.length === 3; v = v[2]) teed.add(v[1])
      const written = new Set(), read = new Set()   // by the statements since
      for (let q = p + 1; q < list.length; q++) {
        const t = list[q]
        if (!isArr(t) || t[0] !== 'local.set' || t.length !== 3 || t[1] === a || !plain(t[2])) break
        const b = t[1], y = t[2], ys = getsOf(y, new Set())
        // (Y the read of `a` or of a local X went through; or X again, which reads no new value)
        const same = y[0] === 'local.get' && (y[1] === a || teed.has(y[1])) && !written.has(y[1])
        const again = !same && plain(x) && !ys.has(a) && ![...ys].some(c => written.has(c))
        const pair = (same || again) && !written.has(b) && !read.has(b) && !teed.has(b) ? pairOf(a, b) : null
        if (pair && !pair.ends.has(s)) { pair.joint.push({ first: s, second: t, x: same ? null : x, y: same ? null : y, stmt: true }); pair.ends.add(t) }
        written.add(b)
        for (const c of ys) read.add(c)
      }
    }
  }
  const walk = (n) => {
    if (!isArr(n)) return
    if (isWrite(n)) {
      (writes.get(n[1]) ?? writes.set(n[1], []).get(n[1])).push(n)
      // (one value written to two, and to each local it is teed through below)
      if (n.length === 3) for (let v = n[2]; isArr(v) && v[0] === 'local.tee' && v.length === 3; v = v[2]) pairOf(n[1], v[1])?.joint.push({ first: v, second: n, x: null, y: null, stmt: false })
    }
    if (n[0] === 'block' || n[0] === 'loop' || n[0] === 'then' || n[0] === 'else') run(n, 1)
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  for (let i = bodyStart; i < fn.length; i++) walk(fn[i])
  run(fn, bodyStart)

  const held = new Map(pairs)
  const one = (a, b) => a === b || held.has(keyOf(a, b))
  const equal = (x, y) => {
    if (!isArr(x) || !isArr(y)) return x === y
    if (x.length !== y.length || x[0] !== y[0]) return false
    if (x[0] === 'local.get') return types.has(x[1]) && types.has(y[1]) ? one(x[1], y[1]) : x[1] === y[1]
    for (let i = 1; i < x.length; i++) if (!equal(x[i], y[i])) return false
    return true
  }
  // (a write of one alone is no write of both)
  const both = j => j.x === null || equal(j.x, j.y)
  const whole = pair => [pair.a, pair.b].every(name => (writes.get(name) ?? []).every(w => pair.joint.some(j => (j.first === w || j.second === w) && both(j))))
  for (let left = true; left;) { left = false; for (const [key, pair] of held) if (!whole(pair)) { held.delete(key); left = true } }
  if (!held.size) return false

  // Each local's own: the first declared of those it is one with.
  const own = new Map()
  const find = name => { let r = name; while (own.has(r)) r = own.get(r); return r }
  for (const pair of held.values()) { const a = find(pair.a), b = find(pair.b); if (a !== b) own.set(order.get(a) < order.get(b) ? b : a, order.get(a) < order.get(b) ? a : b) }
  const gone = new Set()
  for (const pair of held.values()) for (const j of pair.joint) if (j.stmt && both(j)) gone.add(j.second)
  const rewrite = (n) => {
    if (!isArr(n)) return
    for (let i = n.length - 1; i >= 1; i--) {
      const c = n[i]
      if (!isArr(c)) continue
      if (gone.has(c)) { n.splice(i, 1); continue }
      rewrite(c)
    }
    if ((n[0] === 'local.get' || isWrite(n)) && own.has(n[1])) n[1] = find(n[1])
    // (one value written to a local twice is written once)
    while (isWrite(n) && n.length === 3 && isArr(n[2]) && n[2][0] === 'local.tee' && n[2].length === 3 && n[2][1] === n[1]) n[2] = n[2][2]
    // (and a test of both is a test of one)
    if ((n[0] === 'i32.and' || n[0] === 'i32.or') && n.length === 3 && plain(n[1]) && equal(n[1], n[2])) { const x = n[1]; n.length = 0; n.push(...x) }
  }
  for (let i = fn.length - 1; i >= bodyStart; i--) { if (gone.has(fn[i])) fn.splice(i, 1); else rewrite(fn[i]) }
  for (let i = bodyStart - 1; i >= 2; i--) if (isArr(fn[i]) && fn[i][0] === 'local' && own.has(fn[i][1])) fn.splice(i, 1)
  if (assume) for (const facts of assume.values()) for (const [name, fact] of [...facts]) {
    if (!own.has(name)) continue
    facts.delete(name)
    if (!facts.has(find(name))) facts.set(find(name), fact)
  }
  return true
}
