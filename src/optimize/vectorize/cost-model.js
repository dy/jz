import { walkAst } from '../../ast.js'
import { f32Const } from '../float32.js'
import { isLocalGet, readStep } from './addr-model.js'
import { accessWidth } from './alias.js'
import { PURE, SPLAT } from './hoist-splats.js'
import { LOAD_OPS, STORE_OPS } from './lane-tables.js'
import { isArr } from './node-utils.js'
import { strips } from './scaffold.js'

// ---- Cost model: the cycles a pass takes, read two ways ----
//
// `time` is the measure: the longer of what a core has to do in a pass and what it has to wait for.
// To do (`cycles`): the ops, by the units they run on. A core starts integer ops on units of their
// own and every op of a float or a vector on fewer others, so a pass is bound by whichever is the
// busier, or by all it starts together: a scalar loop's address arithmetic runs beside its floats,
// where a strip's lanes compete for the same few units. To wait for (`chain`): what a pass takes
// from the pass before, a sum's last add or a generator's word. A strip that runs its passes' links
// one after another waits as long as they did, and lanes for the rest of them gain nothing.
//
// `isProfitable` is a lowering's own gate (the superword map, the reductions): the strip's time over
// the passes it runs, against a pass of the loop as written. `passCost` is the chooser's (index.js):
// what a lift costs a pass, over every lowering alike.
//
// The numbers were fitted to 123 kernels, each timed as a forced lift and as its scalar loop on an
// Apple M4. Two of the lifts it takes run over a twentieth longer than the loop (`x % 3` 1.20 of it,
// a complex product 1.07), and it declines four that save as much. A branch costs what its data makes
// of it (four arms: the lift takes 2.1 times as long over data the core foretells, 0.4 over random),
// so a pass is weighed over three kinds of data (`between`). A weight that holds one kernel alone is
// no evidence: refit them all.
const INT_UNITS = 5, LANE_UNITS = 2.5, WIDTH = 6
// The branch back and the counter, in cycles a strip or a pass (an engine runs a few rounds of a small loop to a branch).
const LOOP = 0.25
// (ops that hold their unit longer than one; a lane's way to an integer register and back. A division every
// cycle on the M4 is one in 4.0 on a Xeon 6975P-C and 4.5 on an EPYC 7763: between them)
const LANE_COST = { div: 6, sqrt: 6, extract_lane: 2, extract_lane_s: 2, extract_lane_u: 2, replace_lane: 2, splat: 2, all_true: 2, any_true: 2, bitmask: 3 }
/** Lanes packed into half their width: by a pack that saturates, one instruction on x64 and two on arm64; by
 *  an unzip of their low bytes, five and one. A shuffle V8 has no such form for is two table lookups on either. */
export const PACK = 1.5, UNZIP = 2.5
const LOOKUP = 3
const shuffleCost = (n) => {
  const at = (k) => Number(n[1 + k]), step = [8, 4, 2, 1].find(b => { for (let k = 0; k < 16; k++) if (at(k) % b !== k % b || at(k) - k % b !== at(k - k % b)) return false; return true })
  if (step >= 4) return 1
  const lane = (k) => at(k * step) / step, per = 16 / step, first = lane(0)
  let zips = true, unzips = true
  for (let k = 0; k < per; k++) {
    if (lane(k) % per !== (first + (k >> 1)) % per) zips = false
    if (lane(k) % per !== (first + 2 * k) % per) unzips = false
  }
  return zips ? 1 : unzips ? UNZIP : LOOKUP
}
const INT_COST = { div_s: 4, div_u: 4, rem_s: 4, rem_u: 4 }
// The cycles of a call, and of the one that answers for two lanes (lane-tables.js PPC_CALL2), timed over
// random operands: two lanes at once are worth it by how much their function shares, not by two.
const CALL = 10
const CALLS = {
  '$math.sin': 9, '$math.sin2': 16, '$math.cos': 9, '$math.cos2': 18, '$math.atan2': 26, '$math.atan2_2': 19,
  '$math.log': 11, '$math.log_v': 17, '$math.exp': 9, '$math.exp_v': 14, '$math.exp2': 8, '$math.exp2_v': 13,
  '$math.pow': 31, '$math.pow2': 48, '$math.pow_b': 13, '$math.pow_b_v': 19, '$math.pow_fold': 24, '$math.pow_fold_v': 21,
  '$math.pow_fifths': 21, '$math.pow_fifths_v': 19, '$math.cbrt': 10, '$math.cbrt_v': 16, '$math.hypot': 4, '$math.hypot_2': 12,
  '$math.sign': 2, '$math.sign_v': 2, '$__rem': 8, '$__rem_v': 18,
}
// A branch the data takes at random costs its pass this much, half of some fifteen cycles less what runs meanwhile.
const MISS = 4
// (a float's lane is the register's own: the lowest is read for nothing. A single's put among four takes the one
// unit Intel's cores shuffle on: two gathers of four words, their sum and its store ran 1.36 of the loop's time on
// a Xeon 8370C and 1.60 on a 6973P-C, 0.88 on the M4)
const FLOAT_LANE = { 'f64x2.extract_lane': 1, 'f32x4.extract_lane': 1, 'f64x2.replace_lane': 1, 'f32x4.replace_lane': 2.25 }
/** A vector of zeros. */
export const isZero = (v) => isArr(v) && (v[0] === 'v128.const' ? v.slice(2).every(c => Number(c) === 0) : v[0].endsWith('.splat') && isArr(v[1]) && v[1][0].endsWith('.const') && Object.is(Number(v[1][1]), 0))
/** Arms a lift takes for values past its lanes' own conversion: they weigh nothing. */
export const rare = new WeakSet()
/** The arm of an `if` that asks `c` taken only by a number past the integers a double tells apart
 *  (`|x| < 2^53` and its negation: a remainder's long division), or null. Neither the loop nor its lanes
 *  weigh it: few programs hold such numbers, and `x % 7` in lanes takes 0.60 of the time without them. */
export const farArm = (c) => {
  if (!isArr(c)) return null
  if (c[0] === 'i32.eqz') { const arm = farArm(c[1]); return arm && (arm === 'then' ? 'else' : 'then') }
  return c[0] === 'f64.lt' && c[1][0] === 'f64.abs' && c[2][0] === 'f64.const' && Number(c[2][1]) >= 2 ** 53 ? 'else' : null
}
/** The arm of the choice `n` that answers for an index past its array, or null: a constant where the other arm
 *  reads by an index the condition bounds (`tests`: the locals that hold such a condition). An index past the
 *  end is the program's fault or its last pass. */
const missArm = (n, tests) => {
  const [, , c, a, b] = n
  // (an element stored where its index is one)
  if (isArr(n[2]) && n[2][0] === 'then' && n[2].length === 2 && STORE_OPS[n[2][1]?.[0]] && !(n[3]?.length > 1) && bounds(n[1], tests)) return 'else'
  if (n.length !== 5 || !isArr(n[1]) || n[1][0] !== 'result' || !bounds(c, tests)) return null
  const constant = (arm) => arm.length === 2 && isArr(arm[1]) && (arm[1][0].endsWith('.const') || arm[1][0] === 'global.get')
  return constant(b) && !constant(a) ? 'else' : constant(a) && !constant(b) ? 'then' : null
}
/** Whether `c` asks an index against a length (`tests`: the locals that hold such an answer). */
export const bounds = (c, tests) => isArr(c) && (c[0] === 'i32.lt_u' || c[0] === 'i32.ge_u' || c[0] === 'local.get' && tests.has(c[1]) || c[0] === 'i32.eqz' && bounds(c[1], tests))
const scales = (n) => isArr(n) && n[0] === 'i32.shl' && isArr(n[2]) && n[2][0] === 'i32.const' && Number(n[2][1]) <= 3
const isLoad = (n) => typeof n[0] === 'string' && n[0].includes('.load'), isStore = (n) => typeof n[0] === 'string' && n[0].includes('.store')
const isFloat = (op) => /^f(32|64)\./.test(op)
const isLanes = (op) => /^(v128|[if]\d+x\d+)\./.test(op)
/** Whether `n` holds an op of lanes at all. */
export const hasLanes = (n) => isArr(n) && (typeof n[0] === 'string' && isLanes(n[0]) || n.some(hasLanes))
const own = (table, key) => Object.hasOwn(table, key) ? table[key] : undefined
const NONE = new Map()
// What a loop over the bits of a mask costs beside its rounds: no core foretells how many it makes, nor learns it before
// the mask has come out of the lanes; and what a round does waits for that mask, where a pass of the loop as written
// runs beside the ones about it. (A word a pass below a limit adds to a bin, in strips of four, cycles a strip where one
// in four is below, half, seven in eight: 14, 29 and 35 on an Apple M4, 19, 23 and 22 on an EPYC 7763; the loop as
// written 13, 38 and 9, and 28, 47 and 19. Two elements exchanged where the place one names is further on: 1.10 to 1.44
// of the loop's time on the M4, 0.58 to 0.83 on three x64, over data a core has learnt 1.5 to 1.7 and 0.85 to 1.35.)
const ROUNDS = 3 * MISS, LATE = 1.5
// The data the branches of a pass see, by how often the dearer arm is the one taken: never, by one pass
// in four, or by any pass, no core foretelling which.
const NEVER = 0, SOME = 0.25, ANY = 1
// (and by nearly every pass, which a core foretells: what a strip may lose on by far)
const MOST = 2
// What a value made of the counter by stays: like the pass before's, but for a few passes of a row. An element read
// is any, and so is what a product of words or their bits mix.
const CALM = /^(?:(?:f32|f64|f32x4|f64x2)\.(?!load|store)\w+|i(?:8|16|32|64)(?:x\d+)?\.(?:const|splat|add|sub|shl|neg|abs|eqz?|ne|[lg][te](?:_[su])?|(?:wrap|extend|narrow|trunc|relaxed_trunc|extract_lane|replace_lane)\w*|(?:min|max)_[su]|shuffle|(?:all|any)_true|and|or)|v128\.(?:const|and|or|not|andnot|bitselect|any_true)|select|if|then|else|result|local\.tee|global\.get|call)$/
/** The block `n` with what a branch to its end passes over (a `continue`) as the arm of an `if`, which it is. */
const forked = (n) => {
  const label = n[1], skips = (s) => isArr(s) && s[1] === label && s.length === 2 && s[0] === 'br'
  if (typeof label !== 'string' || label[0] !== '$') return n
  for (let i = 2; i < n.length - 1; i++) {
    const s = n[i], leaves = isArr(s) && s[0] === 'br_if' && s[1] === label && s.length === 3
    if (!leaves && !(isArr(s) && s[0] === 'if' && isArr(s[2]) && s[2][0] === 'then' && skips(s[2].at(-1)))) continue
    const rest = forked(['block', label, ...n.slice(i + 1)]).slice(2)
    return [...n.slice(0, i), leaves ? ['if', s[2], ['then'], ['else', ...rest]] : ['if', s[1], s[2], ['else', ...s[3]?.slice(1) ?? [], ...rest]]]
  }
  return n
}
/** The label of a loop over the bits of a strip's condition, a round for each pass it holds in (superword.js). */
export const BITS = '$__bits'
/** That loop, where the arms of the `if` `n` are it alone, or the strips' way out ahead of it. */
const bitsIn = (n) => { const arm = n[2], loop = n.length === 3 && isArr(arm) && arm[0] === 'then' ? arm.at(-1) : null; return loop?.[0] === 'loop' && typeof loop[1] === 'string' && loop[1].startsWith(BITS) ? loop : null }
/** Whether a branch asks for a strip's every pass at once: the arm runs where one of them takes it. */
const asksAll = (n) => isArr(n) && (/_true$/.test(n[0]) || n[0] === 'i32.eqz' && asksAll(n[1]))
const ORDER = /^[if](?:32|64)\.[lg][te](?:_[su])?$/
/** The writes of each local under `n`, counted into `into`. */
const counted = (n, into) => { walkAst(n, { enter: c => { if (c[0] === 'local.set' || c[0] === 'local.tee') into.set(c[1], (into.get(c[1]) ?? 0) + 1) } }) }
/**
 * The cycles of the ops of `nodes`, an expression the pass has the value of counted once, over data
 * whose passes take the dearer arm of an `if` as `often` as that, `lanes` of them at a time (an arm of a strip
 * runs where one of its passes takes it). Where the condition stays from pass to pass (`CALM`) a core foretells
 * it, and the lanes of a strip take an arm together. `by`: the counters, each to its step (null: one only the run
 * knows), which move though no node of these steps them; what reads neither them nor anything set here is made once for every pass, ahead of them (null: no pass
 * follows, and nothing is). `bare`: but for the arithmetic of the
 * addresses that step with the counter, and every start and every unit counted, not the busiest alone.
 */
function cycles(nodes, often, lanes, by, bare = false) {
  // (`spent`: cycles nothing else starts in, a call's or a missed branch's)
  const data = often, missed = data === MOST ? 0 : Math.min(1, 2 * often)
  often = Math.min(1, often)
  // (`arms`: those open about the node; `erratic`: those of them no core foretells)
  let int = 0, lane = 0, all = 0, spent = 0, next = 0, arms = 0, erratic = 0
  const onInt = (k) => { int += k; all += k }, onLane = (k) => { lane += k; all += k }
  const sum = () => (bare ? int / INT_UNITS + lane / LANE_UNITS + all / WIDTH : Math.max(int / INT_UNITS, lane / LANE_UNITS, all / WIDTH)) + spent
  // The number of a value: an expression's by its text over its operands', a local's by what it was set to
  const values = new Map(), held = new Map()
  const known = (key) => values.get(key) ?? (values.set(key, next), next++)
  // The doubles that hold a single, each with the conversions made for it: read as a single it is that one, and
  // neither conversion is made (float32.js)
  const singles = new Map(), tests = new Set()
  // An address as `[text, bytes]`, a constant away from the others of its text, which are its offsets
  const place = (n) => {
    if (n[0] === 'i32.const') return ['', Number(n[1])]
    if (n[0] === 'local.get') return ['v' + visit(n), 0]
    const [a, b] = n[0] === 'i32.add' || n[0] === 'i32.sub' || n[0] === 'i32.shl' || n[0] === 'i32.mul' ? [place(n[1]), place(n[2])] : []
    if (!a || !b) return null
    if (n[0] === 'i32.add') return [a[0] && b[0] ? `(${a[0]}+${b[0]})` : a[0] || b[0], a[1] + b[1]]
    if (b[0]) return a[1] || b[1] ? null : [`(${a[0]}${n[0]}${b[0]})`, 0]
    return n[0] === 'i32.sub' ? [a[0], a[1] - b[1]] : [a[0] && `(${a[0]}${n[0]}${b[1]})`, n[0] === 'i32.shl' ? a[1] << b[1] : a[1] * b[1]]
  }
  // (what reads nothing the pass sets is made ahead of it, by the loop as written and by its strips)
  let still = false
  const writes = new Map(), calm = new Set()
  for (const n of nodes) {
    counted(n, writes)
    const step = readStep(n)
    if (step?.by) calm.add(step.name)
  }
  const stays = (n) => !isArr(n) || (n[0] === 'local.get' ? !writes.has(n[1]) || calm.has(n[1]) : CALM.test(n[0]) && (n[0] !== 'call' || own(CALLS, n[1]) != null) && n.every(stays))
  const stands = (n) => !isArr(n) || (n[0] === 'local.get' ? !writes.has(n[1]) && !by.has(n[1]) : (PURE.test(n[0]) || SPLAT.test(n[0])) && n.every(stands))
  // A branch that keeps the best yet (`if (x > m) m = x`): what it asks is what it set last, so the next that beats it
  // is rare, or every pass does. A core foretells it, but in a short run: a row of n in any order takes it some ln n
  // times, 7 of 1,024 passes and 3 of 16. (A maximum of 16 Numbers ran 1.5 to 1.7 times longer as written than in
  // lanes of two on a Xeon 8573C and an EPYC 7763, 1.9 to 2.2 on a 9V74 and a 9V45.)
  const best = (n) => {
    if (by?.has(BRIEF)) return false
    const own = new Map(), arm = (c) => isArr(c) && (c[0] === 'then' || c[0] === 'else')
    for (const c of n) if (arm(c)) counted(c, own)
    // (set in an arm alone, or to what the choice leaves where an arm leaves it as it was: `m = x > m ? x : m`)
    const left = (name) => { const v = nodes.find(s => s[0] === 'local.set' && s[1] === name)?.[2]
      return v === n ? n.some(c => arm(c) && isLocalGet(c[1], name)) : isLocalGet(v) && own.has(v[1]) && n.some(c => arm(c) && c.some(x => x[0] === 'local.set' && x[1] === v[1] && isLocalGet(x[2], name))) }
    const keeps = (name) => own.has(name) ? own.get(name) === writes.get(name) : writes.get(name) === 1 && left(name)
    const kept = (c) => isArr(c) && (ORDER.test(c[0]) ? [c[1], c[2]].some(x => isLocalGet(x) && keeps(x[1])) : !c[0].includes('.load') && c.some(kept))
    return n.some(c => isArr(c) && !arm(c) && kept(c))
  }
  const visit = (n) => {
    if (!by || still || !isArr(n) || n[0] === 'local.get' || !stands(n)) return op(n)
    const at = [int, lane, all, spent]
    still = true
    const v = op(n)
    still = false
    ;[int, lane, all, spent] = at
    return v
  }
  const op = (n) => {
    if (!isArr(n) || rare.has(n)) return
    const op = n[0]
    if (op === 'local.get') return held.get(n[1]) ?? known(n[1])
    if (op === 'local.set' || op === 'local.tee') {
      const v = visit(n[2]) ?? next++
      if (bounds(n[2], tests)) tests.add(n[1])
      if (!erratic && stays(n[2])) { if (!arms || !held.has(n[1])) calm.add(n[1]) } else calm.delete(n[1])
      held.set(n[1], arms ? next++ : v)
      return v
    }
    // (a loop inside the pass, by the trips it is taken to make: nothing starts beside them, and a value of the
    // trip is none of what follows)
    if (op === 'loop') {
      spent += tripsOf(n) * tripOf(n, data, lanes, bare)
      walkAst(n, { enter: c => { if (c[0] === 'local.set' || c[0] === 'local.tee') held.set(c[1], next++) } })
      return next++
    }
    if (op === 'exit' || op === 'br_if') { onInt(1); visit(n[n.length - 1]); return next++ }
    if (op === 'block') { for (const s of forked(n)) visit(s); return next++ }
    if (op === 'if') {
      onInt(1)
      const rounds = bitsIn(n)
      if (rounds) {
        visit(n[1])
        spent += often * lanes * tripOf(rounds, data, 1, bare) * LATE + ROUNDS * Math.min(1, 2 * often)
        walkAst(rounds, { enter: c => { if (c[0] === 'local.set' || c[0] === 'local.tee') held.set(c[1], next++) } })
        return next++
      }
      let far = missArm(n, tests)
      for (const c of n) if (isArr(c) && c[0] !== 'then' && c[0] !== 'else') { visit(c); far ??= farArm(c) }
      const foretold = n.every(c => !isArr(c) || c[0] === 'then' || c[0] === 'else' || stays(c)) || best(n)
      const every = n.filter(c => isArr(c) && (c[0] === 'then' || c[0] === 'else' && c.length > 1)), sides = every.filter(c => !rare.has(c) && c[0] !== far && !c.some(x => x.cold === true))
      // (a branch every pass takes alike)
      if (sides.length < every.length || far === 'else' && every.length === 1) {
        arms++
        if (!foretold) erratic++
        for (const c of sides) for (let i = 1; i < c.length; i++) visit(c[i])
        arms--
        if (!foretold) erratic--
        return next++
      }
      const from = [int, lane, all, spent]
      // (each arm's own cycles: `[cheaper, dearer]`)
      const ends = sides.length < 2 ? [[from, sum()]] : []
      arms++
      if (!foretold) erratic++
      for (const c of sides) {
        [int, lane, all, spent] = from
        for (let i = 1; i < c.length; i++) visit(c[i])
        ends.push([[int, lane, all, spent], sum()])
      }
      arms--
      if (!foretold) erratic--
      if (ends.length > 1 && ends[1][1] < ends[0][1]) ends.reverse()
      const share = !foretold && n.some(asksAll) ? 1 - (1 - often) ** lanes : often, [less, more] = [ends[0][0], (ends[1] ?? ends[0])[0]]
      ;[int, lane, all, spent] = less.map((x, i) => x + (more[i] - x) * share)
      // (one inside another's arm is come to by half the passes)
      if (!foretold) spent += MISS * missed / 2 ** erratic
      return next++
    }
    const dot = typeof op === 'string' ? op.indexOf('.') : -1, name = dot < 0 ? op : op.slice(dot + 1)
    if (LOAD_OPS[op] || STORE_OPS[op] || dot > 0 && (name.startsWith('load') || name.startsWith('store'))) {
      let i = 1, off = 0
      for (; !isArr(n[i]); i++) if (n[i].startsWith?.('offset=')) off = Number(n[i].slice(7))
      const p = place(n[i]), at = p ? p[0] : 'v' + visit(n[i])
      if (p && !values.has('@' + at)) { known('@' + at); if (!bare) visit(n[i]) }
      let key = `${op} ${at} ${off + (p?.[1] ?? 0)}`
      for (i++; i < n.length; i++) key += ' ' + (isArr(n[i]) ? visit(n[i]) : n[i])
      if (name.startsWith('load') && values.has(key)) return values.get(key)
      all++
      if (name.endsWith('_lane')) onLane(name === 'load64_lane' ? 1 : 2)
      return known(key)
    }
    let key = op
    const of = []
    for (let i = dot < 0 && typeof op !== 'string' ? 0 : 1; i < n.length; i++) {
      // (an index of up to eight bytes is scaled as it is added)
      if (op === 'i32.add' && scales(n[i])) key += ` i32.shl ${visit(n[i][1])} ${n[i][2][1]}`
      else key += ' ' + (of[i] = isArr(n[i]) ? visit(n[i]) : n[i])
    }
    if (op === 'call') { spent += own(CALLS, n[1]) ?? CALL; return next++ }
    if (dot < 0 && op !== 'select') return next++
    if (values.has(key)) return values.get(key)
    if (op === 'f32.demote_f64' && singles.has(of[1])) { onLane(-singles.get(of[1])); singles.set(of[1], 0); return known(key) }
    if (op === 'f64.promote_f32') singles.set(next, 1)
    else if (op === 'f64.const' ? f32Const(n[1]) : op === 'select' && singles.has(of[1]) && singles.has(of[2])) singles.set(next, op === 'select' ? singles.get(of[1]) + singles.get(of[2]) : 0)
    // (one value for every pass is set ahead of the strips: hoist-splats.js)
    if (name === 'const' || op === 'global.get' || name === 'splat' && isArr(n[1]) && n[1][0].endsWith('.const')) return known(key)
    // (a float's choice is a unit of the floats': `fcsel`, a branch over a move on x64)
    if (op === 'select' && isArr(n[1]) && isArr(n[2]) && (isFloat(n[1][0]) || isFloat(n[2][0]))) onLane(1)
    else if (op === 'i8x16.shuffle') onLane(shuffleCost(n))
    else if (isLanes(op) && name.startsWith('narrow')) onLane(PACK)
    // (one op on arm64, three on x64)
    else if (bare && name === 'bitselect') onLane(2)
    else if (isLanes(op)) onLane(name === 'splat' && op[0] === 'f' ? 0 : name === 'extract_lane' && Number(n[1]) === 0 ? (own(FLOAT_LANE, op) ?? 2) - 1 : own(FLOAT_LANE, op) ?? own(LANE_COST, name) ?? 1)
    // (a value converted alone is two ops on x64, whose register is cleared first: a sum of singles ran 0.75 to 0.94
    // of its time two at once on EPYC 7763 and 9V45, a sum of integers 0.64 to 0.91, either 0.88 to 1.33 on an Apple M4)
    else if (op[0] === 'f' || name.startsWith('trunc')) onLane(bare && (op === 'f64.promote_f32' || op.startsWith('f64.convert_i32')) ? 1.5 : own(LANE_COST, name) ?? 1)
    else onInt(own(INT_COST, name) ?? 1)
    return known(key)
  }
  for (const n of nodes) visit(n)
  return sum()
}
// The trips a loop inside a pass is taken to make where its bound does not say: enough that its trip is most of the pass.
const TRIPS = 12
const tripsOf = (loop) => loop.trips ?? TRIPS
/** Notes that an entry of `loop` makes `trips` trips: `sure`, no other number; else at most. */
export const counts = (loop, trips, sure) => { if (sure || trips < TRIPS) loop.trips = Math.max(1, trips) }
/** The loops a lift was taken for, each to what a trip of it costs: those past its last strip run in the narrower strips
 *  beside it (`rest`, passCost), or as written. */
const tripCost = new WeakMap()
export const takes = (loop, { cost, lanes, rest }) => {
  const trips = tripsOf(loop), over = trips % lanes, short = rest ? over - over % rest.lanes : 0, left = over - short
  tripCost.set(loop, ((trips - over) * cost + (short ? short * rest.cost : 0) + (left ? left * tripOf(loop, SOME, 1, false) : 0)) / trips)
}
/** The cycles of a trip of the loop `n`: what it has to do, or what it waits for from the one before. */
const tripOf = (n, often, lanes, bare) => {
  const body = n.slice(typeof n[1] === 'string' ? 2 : 1)
  return tripCost.get(n) ?? (bare ? cycles(body, often, lanes, NONE, true) : Math.max(cycles(body, often, lanes, NONE) + LOOP, chain(body, often, lanes, NONE)))
}
/**
 * What a lift costs one pass of the loop it lifts, the one measure the chooser compares
 * (index.js): of the loops the lift emits beside the loop as written (`scalarLoop`, its tail,
 * not counted), the one running the most passes at a time, its body's time over those
 * passes. A loop runs as many passes at a time as a strip's counter steps there
 * (scaffold.js `strips`), one where it steps none. A lift
 * with no loop of its own (a bulk copy) costs nothing a pass. `work`: of that, what a core has to do; `rest`: the
 * narrower strips beside them, which run what they leave, or null.
 */
export function passCost(r, scalarLoop) {
  const ivs = new Set()
  walkAst(r.wrapper, { enter: n => { const at = strips.get(n); if (at) ivs.add(at.iv) } })
  let best = null, rest = null
  const visit = (n) => {
    if (!isArr(n) || n === scalarLoop) return
    if (n[0] === 'loop') {
      let w = 1
      for (let i = 2; i < n.length; i++) { const st = readStep(n[i]); if (st && st.by && ivs.has(st.name)) w = Math.max(w, Math.abs(st.by)) }
      const cost = time(n.slice(2), w, NONE) / w, work = tasks(n.slice(2), w, NONE) / w
      if (!best || w > best.w || (w === best.w && cost < best.cost)) { if (best?.w > 1 && best.w < w) rest = best; best = { w, cost, work } }
      else if (w > 1 && w < best.w && !(rest?.w > w)) rest = { w, cost }
      return
    }
    for (let i = 1; i < n.length; i++) visit(n[i])
  }
  visit(r.wrapper)
  return best ? { cost: best.cost, work: best.work, lanes: best.w, rest: rest && { cost: rest.cost, lanes: rest.w } } : { cost: 0, work: 0, lanes: 1, rest: null }
}

// The cycles an op keeps its reader waiting: 3 for a float's or a load, more for a division, 1 for an integer's.
// (the greater of two by `<`, the lesser: a comparison and a choice on arm64, 4 cycles there and on Intel's cores)
const LATENCY = { mul: 3, div: 7, div_s: 7, div_u: 7, rem_s: 7, rem_u: 7, sqrt: 7, pmax: 4, pmin: 4 }
const latencyOf = (op) => {
  const name = op.slice(op.indexOf('.') + 1)
  return own(LATENCY, name) ?? (op[0] === 'f' || name.startsWith('load') ? 3 : 1)
}
// A load of bytes only some of which the newest store there wrote waits until that store has left the core. (An element
// stored three ahead of a vector that reads it: 21 cycles a strip of two on an Apple M4, 13 times the loop's time.)
const STALL = 12
/**
 * The cycles a pass of `nodes` waits for the pass before it: the longest way from what one leaves in
 * the locals and in the bytes it stores to what the next does, by how far each round of a few takes it. (An arm
 * keeps it waiting as often as it runs.)
 */
function chain(nodes, often, lanes, by) {
  often = Math.min(1, often)
  const depth = new Map(), none = -Infinity
  let loads = false, writes = false
  for (const s of nodes) walkAst(s, { enter: n => {
    if (n[0] === 'local.set' || n[0] === 'local.tee') depth.set(n[1], 0)
    else if (isLoad(n)) loads = true
    else if (isStore(n)) writes = true
  } })
  // Memory a pass before may have written: a word as the sum of what stood in the locals ahead of the first round,
  // `[bytes, name, factor, …]`, and each store by the sum it is at, the last first
  const words = new Map(), laneWords = new Map(), stored = [], keeps = loads && writes
  let fresh = 0, nth = 0
  const word = (n) => {
    if (n[0] === 'i32.const') return [Number(n[1])]
    if (n[0] === 'local.get') return words.get(n[1]) ?? [0, n[1], 1]
    if (n[0] === 'local.tee') return word(n[2])
    if (n[0] === 'i32x4.extract_lane') return wordsOf(n[2])?.[Number(n[1])] ?? null
    if (n[0] === 'global.get') return [0, n[1], 1]
    const [a, b] = n[0] === 'i32.add' || n[0] === 'i32.sub' || n[0] === 'i32.shl' || n[0] === 'i32.mul' ? [word(n[1]), word(n[2])] : []
    if (!a || !b) return null
    if (n[0] === 'i32.add' || n[0] === 'i32.sub') return summed(a, b, n[0] === 'i32.add' ? 1 : -1)
    return b.length === 1 ? summed([0], a, n[0] === 'i32.shl' ? 2 ** (b[0] & 31) : b[0]) : null
  }
  // (the words of four lanes, or null: an address each pass takes out of one is the sum it was made of)
  const wordsOf = (n) => {
    if (n[0] === 'local.get') return laneWords.get(n[1]) ?? null
    if (n[0] === 'local.tee') return wordsOf(n[2])
    if (n[0] === 'i32x4.splat') { const w = word(n[1]); return w && [w, w, w, w] }
    if (n[0] === 'v128.const') return n[1] === 'i32x4' ? n.slice(2).map(k => [Number(k)]) : null
    if (n[0] === 'i32x4.shl') { const a = wordsOf(n[1]), b = word(n[2]); return a && b?.length === 1 ? a.map(w => w && summed([0], w, 2 ** (b[0] & 31))) : null }
    if (n[0] !== 'i32x4.add' && n[0] !== 'i32x4.sub') return null
    const a = wordsOf(n[1]), b = a && wordsOf(n[2])
    return b ? a.map((w, i) => w && b[i] && summed(w, b[i], n[0] === 'i32x4.add' ? 1 : -1)) : null
  }
  const summed = (a, b, k) => {
    const out = [...a]
    out[0] += b[0] * k
    for (let i = 1; i < b.length; i += 2) {
      const at = out.indexOf(b[i], 1)
      if (at < 0) out.push(b[i], b[i + 1] * k)
      else if (!(out[at + 1] += b[i + 1] * k)) out.splice(at, 2)
    }
    return out
  }
  const at0 = (n) => {
    let i = 1, off = 0
    for (; !isArr(n[i]); i++) if (n[i].startsWith?.('offset=')) off = Number(n[i].slice(7))
    const w = word(n[i])
    return w && summed(w, [off], 1)
  }
  const newest = (w, width) => stored.find(s => {
    if (s.w.length !== w.length) return false
    const d = summed(w, s.w, -1)
    return d.length === 1 && d[0] < s.width && -d[0] < width
  })
  // (`armed`: how often the arm runs)
  const at = (n, armed) => {
    if (!isArr(n) || rare.has(n)) return none
    const op = n[0]
    if (op === 'local.get') return depth.get(n[1]) ?? none
    if (op === 'loop') return none
    if (op === 'local.set' || op === 'local.tee') {
      const d = at(n[2], armed)
      const from = depth.get(n[1])
      depth.set(n[1], armed === 1 ? d : armed > 0 && d > from ? from + (d - from) * armed : from)
      if (keeps) { laneWords.set(n[1], wordsOf(n[2])); words.set(n[1], word(n[2]) ?? [0, ++fresh, 1]) }
      return d
    }
    if (keeps && isLoad(n)) {
      const w = at0(n), width = accessWidth(op), from = w && newest(w, width), past = from ? summed(w, from.w, -1)[0] : 0
      return Math.max(at(n.find(isArr), armed), from ? from.depth + (past < 0 || past + width > from.width ? STALL : 0) : 0) + latencyOf(op)
    }
    if (keeps && isStore(n)) {
      const w = at0(n), width = accessWidth(op), d = Math.max(at(n.find(isArr), armed), at(n[n.length - 1], armed))
      if (w && armed > 0) {
        const from = newest(w, width)?.depth ?? 0
        stored.unshift({ w, width, depth: armed === 1 ? d : from + Math.max(0, d - from) * armed })
        // (a store by its place among the round's, beside the locals)
        depth.set(++nth, stored[0].depth)
      }
      return none
    }
    // (a branch is foretold: what it tests keeps nothing waiting)
    if (op === 'if') {
      let d = none, far = null
      const share = armed * (missArm(n, NONE) === 'else' ? 1 : n.some(asksAll) ? 1 - (1 - often) ** lanes : often)
      for (let i = 1; i < n.length; i++) if (isArr(n[i]) && n[i][0] !== far) { const arm = n[i][0] === 'then' || n[i][0] === 'else', v = at(n[i], arm ? share : armed); if (arm) d = Math.max(d, v); else far = farArm(n[i]) }
      return d
    }
    let last = none, d = none
    if (op === 'block') n = forked(n)
    for (let i = 1; i < n.length; i++) { last = at(n[i], armed); d = Math.max(d, last) }
    return op === 'call' ? d + (own(CALLS, n[1]) ?? CALL) : op === 'select' ? d + 1 : typeof op !== 'string' || !op.includes('.') ? last : d + latencyOf(op)
  }
  const round = () => {
    nth = 0
    for (const s of nodes) at(s, 1)
    for (const [name, step] of by) words.set(name, step == null ? [0, ++fresh, 1] : summed(words.get(name) ?? [0, name, 1], [step * lanes], 1))
    return new Map(depth)
  }
  // (from the third round, when what one takes from the second before it has come)
  round()
  round()
  const from = round()
  round()
  const to = round()
  let most = 0
  for (const [name, d] of to) if (d - from.get(name) > most) most = d - from.get(name)
  return most / 2
}
/** The cycles one run of `nodes` takes, a strip or a pass of the loop as written, by the mean ratio over
 *  the three kinds of data: lanes run both arms of a choice, whichever a pass takes, and what a lift may
 *  lose on the one it has to make up on the others. */
const between = (f) => { const a = f(NEVER), b = f(SOME), c = f(ANY); return a === b && b === c ? a : Math.cbrt(a * b * c) }
const tasks = (nodes, lanes, by) => between(often => cycles(nodes, often, lanes, by) + LOOP)
const over = (nodes, lanes, by) => (often) => Math.max(cycles(nodes, often, lanes, by) + LOOP, chain(nodes, often, lanes, by))
const time = (nodes, lanes, by) => between(over(nodes, lanes, by))

/** What a pass of `body` costs where the loop `inner` in it runs beside the next pass's, scalars both (pair-iterations.js):
 *  a trip of the two waits no longer than one of either. */
export const pairCost = (body, inner) => {
  const trip = inner.slice(typeof inner[1] === 'string' ? 2 : 1), was = tripCost.get(inner)
  const cost = between(often => {
    tripCost.set(inner, Math.max(2 * cycles(trip, often, 1, NONE) + LOOP, chain(trip, often, 1, NONE)) / 2)
    return over(body, 1, NONE)(often)
  })
  if (was == null) tripCost.delete(inner); else tripCost.set(inner, was)
  return cost
}
/** What a pass costs where a strip of `lanes` passes runs `lifted`. (`by`, here and below: the counters.) */
export const stripCost = (lifted, lanes, by) => time(lifted, lanes, by) / lanes
/** The cycles a pass of `body` saves in a strip of `lanes`. */
export const saving = (body, lifted, lanes, by) => time(body, 1, by) - stripCost(lifted, lanes, by)
// What a lift has to save: less is inside the measure's own error, and buys a second loop's bytes. (Of what the
// model puts between 0.9 and this: a copy through a computed index took 0.83 of the loop's time on an Apple M4,
// 0.90 on an EPYC 9V45 and 1.03 on a Xeon 8370C; a log curve of three exponentials and six divisions a pixel 0.91
// on an EPYC 7763, 0.93 on a Xeon 6975P-C, 1.05 on the M4 and 1.19 on an EPYC 9V74.)
const GAIN = 0.95
/** What a float sum in another order than the loop's is weighed by, against the loop as written or in its order: its
 *  rounding is worth a quarter of the time. (An n-body's energies told a sum of forty terms apart at the third digit
 *  after 4,000 steps, for 0.83 of the time on an Apple M4.) */
export const REORDER = 4 / 3
/** Whether `lifted`, `lanes` passes of `body` at a time, is the cheaper: where not, its lowering declines. `worth`: what
 *  its cost is weighed by. */
export const isProfitable = (body, lifted, lanes, by, worth = 1) => stripCost(lifted, lanes, by) * worth < time(body, 1, by) * GAIN
/** Whether the statements `packed` are the cheaper for the straight line `line`, which no pass follows (abreast.js);
 *  `waits`: the loads among them that read what several stores wrote. */
export const isWorthLine = (line, packed, waits) => waits * STALL + between(often => cycles(packed, often, 1, null)) < between(often => cycles(line, often, 1, null)) * GAIN
// What a strip that ends in its passes one by one has to save: most of what it holds is the loop's own work over again,
// for each pass, a run of a few passes has none of its strips, and what the lanes hand them goes through a register at a
// time. (On an Apple M4, by what the model puts them at: a scattered store of a root at 0.55 ran 0.60 to 0.64 of the
// loop's time, weights added to bins at 0.62 ran 0.73 to 0.80, two calls and a blend of one element at 0.86 ran 0.50, a
// recurrence fed by a sine at 0.86 ran 1.0 to 1.09, the last index a test took at 0.87 ran 1.0, elements a test takes
// gathered at 0.90 ran 0.83 to 1.11.) And it saves over no data what it loses over other: where the arms are most of a
// pass and every pass takes them, the lanes hand them all they made and are only in their way (a hairline of 2 or 3
// points inside its image 1.2, buddhabrot's orbits of a few points each 1.15).
const APART_GAIN = 0.88
/** Whether `lifted` is, its passes' own work past the lanes in it. */
export const isWorthTail = (body, lifted, lanes, by, worth, aside) => {
  const own = over(body, 1, by), strip = over(lifted, lanes, by)
  // (strips that step aside where most passes act cost them what asking now and then does)
  const ratio = (often) => aside && often >= ANY ? 1 + (strip(NEVER) + AGAIN) / ASIDE / own(often) : strip(often) / lanes / own(often)
  const [a, b, c, most] = [NEVER, SOME, ANY, MOST].map(ratio)
  return Math.max(a, b, aside ? 0 : c) <= 1 && most <= WORST && Math.cbrt(a * b * c) < APART_GAIN
}
// What the strips take to be left and opened again: a branch no core foretold, their splats and the pass they start at.
const AGAIN = 2 * MISS + 4
/** The most passes run as written ahead of strips that open again. Where many act the strips step aside for the rest of
 *  one, then for `GROWS` more bits' worth of passes each time over: there they are a small part of the time. */
export const ASIDE = 256, GROWS = (lanes) => lanes < 8 ? 2 : 1
/**
 * What a pass costs where strips of `lanes` passes run `lifted`, which asks whether one of them acts, and the loop as
 * written, `body`, the passes from the first that does: `{ mean, pays }`, against a pass of that loop, its arms taken
 * never, by one pass in four and by any. `works`: some act does not leave the loop: as many passes act; else none.
 */
export const idleCost = (body, lifted, lanes, by, works) => {
  const own = over(body, 1, by), none = own(NEVER), asked = over(lifted, lanes, by)
  const strip = (often) => {
    if (!works || !often) return asked(often) / lanes
    // (of a strip that acts the passes ahead of the `first` that does are stepped over; the strips step aside where a
    // quarter or more act)
    const acts = 1 - (1 - often) ** lanes, first = (1 - often) / often - lanes * (1 - often) ** lanes / acts
    const over = (1 / acts - 1) * lanes + first, rest = often < ANY ? lanes - first : ASIDE
    return (asked(often) / acts + AGAIN + rest * none) / (over + rest) + own(often) - none
  }
  const kinds = [NEVER, SOME, ANY], ratio = kinds.map(often => strip(often) / own(often))
  const mean = Math.cbrt(ratio.reduce((a, b) => a * b, 1))
  return { mean, pays: mean < APART_GAIN && ratio.every(r => r <= WORST) }
}
// What strips may lose over data they are not for.
const WORST = 1.15
/** Whether a lift of the whole of `loop` at `cost` a pass is cheaper than its pass with the loops inside it lifted, each
 *  at its own. */
export const beatsInner = (loop, cost) => cost < time(loop.slice(2), 1, NONE) * GAIN
// A strip's branch over an arm none of its passes takes: what a branch the data takes at random costs, twice over.
const LONG = 2 * MISS
/** Whether an arm of a strip is worth a branch over it. */
export const isLong = (arm) => cycles(arm, NEVER, 1, null) > LONG
/** The most passes of a run a core starts the next one beside: what its adds wait for, the loops around it do not. */
export const SHORT = 40
/** Among the counters `by` where the loop's runs are as short. */
export const BRIEF = '#brief'
/**
 * What a pass of a short run costs, `trips` passes in strips of `lanes` and what `ends` them on either side: the work
 * of all of it, the ends and the passes left over twice, which wait for the strips' last. A sum of eleven takes 0.64
 * of the loop's time in strips of two and 1.09 in strips of eight, the cheaper a pass; three rows of three neighbours
 * 1.11 in a strip of two rows and the third as written. (Fitted to 31 kernels in runs of 3 to 40 passes on an Apple
 * M4, each at every width. Of the lifts it takes three ran longer than their loop: 1.16, 1.09 and 1.08 of its time.)
 * What stands through a strip is set ahead of the first, once a run.
 */
export const runCost = (body, lifted, lanes, ends, trips, by) => {
  const standing = (nodes, lanes) => tasks(nodes, lanes, null) - tasks(nodes, lanes, by)
  return (2 * tasks(ends, 1, null) + Math.max(0, standing(lifted, lanes) - standing(body, 1)) + Math.floor(trips / lanes) * tasks(lifted, lanes, by) + 2 * (trips % lanes) * tasks(body, 1, by)) / trips
}
/** Whether a pass of a short run at `cost` (runCost) is the cheaper. */
export const isWorthRun = (body, cost, by) => cost < tasks(body, 1, by)
// What a fold in the loop's own order has to save: a dot product the model puts at 0.89 ran 0.84 to 1.02 of its
// time, two products of one load at 0.91 ran 1.00 to 1.03, a product over bytes at 0.95 ran 1.3 in rows of 32.
const LIGHTER = 0.9
// (its branches foretold: a range's fold before a read is a move by the end, wrap-branches.js, and one read in
// four outside its table took the scalar loop no longer. Weighed as missed, a torus's gathers in lanes ran 1.18
// to 1.39 of the loop's time on an EPYC 9V45)
const bare = (nodes, by) => cycles(nodes, NEVER, 1, by, true)
/** Whether `lifted` loses over none of the three kinds of data. */
const noDearer = (body, lifted, lanes, by) => { const own = over(body, 1, by), strip = over(lifted, lanes, by); return [NEVER, SOME, ANY].every(often => strip(often) <= own(often) * lanes) }
/** Whether `lifted` keeps the pass waiting no longer than `body` does and has less to do: a fold in the
 *  loop's own order waits for its adds either way, and what it saves goes to the loops around it, whose
 *  next row a core starts while this one's adds are still coming in. An address that steps with the counter
 *  and the branch back are no saving: the loop as written sheds both, its passes run in rounds off a pointer
 *  (a sum of loads 0.91 to 1.26 of that loop's time in lanes, a sum beside its squares 1.09 to 1.43, a complex
 *  product 0.88 to 0.97, a product of sums 0.87 to 0.96, on an Apple M4). */
export const isLighter = (body, lifted, lanes, by) => noDearer(body, lifted, lanes, by) && bare(lifted, by) < bare(body, by) * lanes * LIGHTER
