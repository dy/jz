/**
 * Two lanes packed from the same conversion of two scalars pack the scalars and convert the lanes.
 *
 *   (local.set $g (f64x2.splat (f64.promote_f32 A)))
 *   …
 *   … (f64x2.replace_lane 1 (local.get $g) (f64.promote_f32 B)) …
 * becomes
 *   (local.set $g (f32x4.splat A))
 *   …
 *   … (f64x2.promote_low_f32x4 (f32x4.replace_lane 1 (local.get $g) B)) …
 *
 * and alike for `f64.convert_i32_s` and `f64.convert_i32_u` over an i32x4, and where the splat stands
 * in the pair itself, `(f64x2.replace_lane 1 (f64x2.splat (CONV A)) (CONV B))`. The lane conversion is
 * the scalar's own, lane by lane, so the pair is the same two numbers.
 *
 * A lift that reads what no lane can load (vectorize/superword.js) computes each lane's value as
 * a scalar and packs it. Where that value is a word or a single read off memory and widened, x64
 * pays for the scalar widening inside a vector loop: bench/pixel.mjs's loop ran 5.0 ns a pixel so
 * and 2.2 with the words packed and the lanes converted (EPYC 9V45; 6.2 and 3.5 on a Xeon
 * 6975P-C), the pack itself by a shuffle of two splats making no difference (5.0). On arm64 the
 * two forms run alike (5.4 and 5.7 on a Neoverse). The map packs what the loop reads as
 * written, a checked read among it, and the copy of the loop whose reads are proven in range has
 * the bare conversion left: so this runs on the code as it will run, after every copy is made.
 *
 * The local `$g` between its splat and its pair holds the scalars' lanes instead of the
 * numbers', so nothing may read it there. Held to one statement list of one loop: the splat a
 * statement of it, the pair inside a later one under operators alone (no arm a branch may skip),
 * no access of `$g` between the two, every other read of `$g` after the pair in that list or
 * inside its statement, every other write of `$g` in the loop such a splat or such a pair, and
 * no branch between the two to a label inside the loop but the loop's own. A way out of the loop
 * from between them reads `$g` nowhere: outside a loop the function does not access it at all,
 * and each loop that does writes it first.
 *
 * @module optimize/vectorize/pack-raw
 */
const isArr = Array.isArray

// the scalar conversion → the lanes its operands pack into, the conversion of two such lanes
const CONV = {
  'f64.convert_i32_s': ['i32x4', 'f64x2.convert_low_i32x4_s'],
  'f64.convert_i32_u': ['i32x4', 'f64x2.convert_low_i32x4_u'],
  'f64.promote_f32': ['f32x4', 'f64x2.promote_low_f32x4'],
}
const CONTROL = new Set(['block', 'loop', 'if', 'then', 'else', 'try_table', 'try'])
const BRANCH = new Set(['br', 'br_if', 'br_table', 'br_on_null', 'br_on_non_null'])

const isGet = (n, g) => isArr(n) && n[0] === 'local.get' && n[1] === g
const isWrite = (n) => isArr(n) && (n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && n.length === 3
// The conversion a scalar value ends in: `(CONV A)`, or an unlabeled block whose value is one
// (a read behind its bound's test: statements, then the widened load).
const convOf = (v) => !isArr(v) ? null : CONV[v[0]] && v.length === 2 ? v[0]
  : v[0] === 'block' && isArr(v[1]) && v[1][0] === 'result' && v[1][1] === 'f64' && v.length > 2 ? convOf(v[v.length - 1]) : null
// That value with its conversion taken off: `A`, the block answering what it converted.
const bare = (v) => v[0] !== 'block' ? v[1] : ['block', ['result', CONV[convOf(v)][0].slice(0, 3)], ...v.slice(2, -1), bare(v[v.length - 1])]
// `(local.set $g (f64x2.splat V))` → V's conversion
const splatOf = (s) => isArr(s) && s[0] === 'local.set' && s.length === 3 && isArr(s[2]) && s[2][0] === 'f64x2.splat' && s[2].length === 2 ? convOf(s[2][1]) : null
// `(f64x2.replace_lane 1 (local.get $g) V)`, V ending in `conv`
const pairOf = (n, g, conv) => isArr(n) && n[0] === 'f64x2.replace_lane' && n.length === 4 && Number(n[1]) === 1 && isGet(n[2], g) && convOf(n[3]) === conv

const touches = (n, g) => isArr(n) && ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === g || n.some(c => touches(c, g)))

/** The pair of `g` inside statement `s` under operators alone, and its parent: [parent, index], or null. */
function pairIn(s, g, conv) {
  const find = (n) => {
    if (!isArr(n)) return null
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c) || CONTROL.has(c[0])) continue
      if (pairOf(c, g, conv)) return [n, i]
      const hit = find(c)
      if (hit) return hit
    }
    return null
  }
  return find(s)
}

/** Rewrite the packs among the statements of `list` from `from`, the body of a loop labelled
 *  `label` whose inner labels are `inner`; `ok`: the locals a pack may hold (packLocals). */
function inList(list, from, label, inner, ok) {
  for (let i = from; i < list.length; i++) {
    const s = list[i], conv = splatOf(s)
    if (!conv || !ok(s[1])) continue
    const g = s[1]
    if (touches(s[2][1], g)) continue
    let j = i + 1, at = null
    for (; j < list.length; j++) {
      at = pairIn(list[j], g, conv)
      if (at || touches(list[j], g)) break
    }
    if (!at || touches(at[0][at[1]][3], g)) continue
    // Up to the pair, in the order the code runs: no read of $g, and no branch to a label
    // inside the loop but its own (one that could pass the pair and stay in the loop).
    const pair = at[0][at[1]]
    let clean = true, done = false
    const scan = (n) => {
      if (!isArr(n) || done || !clean) return
      if (n === pair) { done = true; return }
      if (isGet(n, g)) clean = false
      if (BRANCH.has(n[0])) for (let k = 1; k < n.length; k++) if (typeof n[k] === 'string' && n[k] !== label && inner.has(n[k])) clean = false
      for (const c of n) scan(c)
    }
    for (let k = i + 1; k <= j; k++) scan(list[k])
    // (the second scalar runs before the pair is written: a branch of its own is held alike)
    done = false
    for (const c of pair[3]) scan(c)
    if (!clean) continue
    const [raw, lanes] = CONV[conv]
    s[2] = [`${raw}.splat`, bare(s[2][1])]
    at[0][at[1]] = [lanes, [`${raw}.replace_lane`, 1, pair[2], bare(pair[3])]]
  }
}

/** Which locals of `fn` a pack of a loop may hold, `(loop, g)`: `g` is accessed in loops alone and
 *  each loop that accesses it writes it first, so no loop reads what another wrote; and every
 *  write of it in this loop is a splat of a conversion or a pair. */
function packLocals(fn) {
  const bad = new Set(), first = new Map(), odd = new Map()
  const of = (m, loop) => m.get(loop) ?? m.set(loop, new Set()).get(loop)
  const walk = (n, loop) => {
    if (!isArr(n)) return
    if (n[0] === 'loop') loop = n
    // (a write's value runs before the write)
    if (isWrite(n)) for (let i = 2; i < n.length; i++) walk(n[i], loop)
    const g = (n[0] === 'local.get' || isWrite(n)) && typeof n[1] === 'string' ? n[1] : null
    if (g && !loop) bad.add(g)
    else if (g) {
      const seen = of(first, loop)
      if (!seen.has(g)) { seen.add(g); if (!isWrite(n)) bad.add(g) }
      if (isWrite(n) && !splatOf(n) && !(isArr(n[2]) && n[2][0] === 'f64x2.replace_lane' && isGet(n[2][2], g))) of(odd, loop).add(g)
    }
    if (!isWrite(n)) for (const c of n) walk(c, loop)
  }
  walk(fn, null)
  return (loop, g) => !bad.has(g) && !odd.get(loop)?.has(g)
}

/** The pairs under `n` whose splat stands in them. */
const inPlace = (n) => {
  if (!isArr(n)) return
  for (const c of n) inPlace(c)
  if (n[0] !== 'f64x2.replace_lane' || n.length !== 4 || Number(n[1]) !== 1 || !isArr(n[2]) || n[2][0] !== 'f64x2.splat') return
  const conv = convOf(n[2][1])
  if (!conv || convOf(n[3]) !== conv) return
  const [raw, lanes] = CONV[conv]
  n.splice(0, 4, lanes, [`${raw}.replace_lane`, 1, [`${raw}.splat`, bare(n[2][1])], bare(n[3])])
}

/** Pack the scalars and convert the lanes, over every loop of `module`'s functions. */
export function packRawLanes(module) {
  if (!isArr(module)) return module
  for (const fn of module) {
    if (!isArr(fn) || fn[0] !== 'func') continue
    let any = false
    const peek = (n) => { if (!isArr(n) || any) return; if (n[0] === 'f64x2.replace_lane') any = true; else for (const c of n) peek(c) }
    peek(fn)
    if (!any) continue
    inPlace(fn)
    const ok = packLocals(fn)
    const visit = (n) => {
      if (!isArr(n)) return
      for (const c of n) visit(c)
      if (n[0] !== 'loop') return
      const label = typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null, inner = new Set()
      const labels = (x) => {
        if (!isArr(x)) return
        if (CONTROL.has(x[0]) && typeof x[1] === 'string' && x[1][0] === '$') inner.add(x[1])
        for (const c of x) labels(c)
      }
      labels(n)
      inList(n, label ? 2 : 1, label, inner, (g) => ok(n, g))
    }
    visit(fn)
  }
  return module
}
