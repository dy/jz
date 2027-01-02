/**
 * Slot-census write hazards (src/compile/program-facts.js:
 * collectSlotWriteHazards + census write observation, module/schema.js reader
 * belts, src/kind.js VT['.'] census deferral).
 *
 * Each test here pins a probed-live miscompile:
 *   1. dyn keyed write `o[k] = v` vs Math.floor elision
 *   2. dyn keyed write of a string vs slotVT NUMBER (raw arithmetic on a box)
 *   3. `.prop=` through an unresolvable receiver vs floor elision
 *   4. compound assign `o.x += 0.5` vs floor elision
 *   5. plain resolvable write of a string vs slotVT NUMBER
 *   6. const-JSON float into a literal-shared sid vs floor elision
 * Plus the precision guards: compound INT writes keep certainty, and the
 * JSON shaped-parser sids keep their sample KINDS (slotTypes observes them —
 * shape divergence at runtime falls back to disjoint generic sids).
 */
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { ctx } from '../src/ctx.js'
import { run, oracle, compileInProcess, jz, compile, funcWat } from './util.js'
import { initSchema } from '../module/schema.js'
import { levels } from './_matrix.js'

// A slot answered for several layouts is one none of them holds in bits (module/schema.js slotBits): such a one is read
// and written where the one layout is known, or by the runtime.
test('slot carriers: a slot answered for several layouts holds a value of any kind in each', () => {
  const facts = { schema: { list: [['n'], ['n'], ['n'], []] }, func: { refinements: new Map() } }
  initSchema(facts)
  const s = facts.schema, slots = new Map([['n', 0]])
  s.idOf = () => null
  s.slotBits = (sid, prop) => prop === 'n' && sid === 1
  for (const [schemaIds, expected] of [[[0, 2], 0], [[0, 1], -1], [[1, 1], -1], [[2], 0]]) {
    facts.func.refinements.set('record', { schemaIds, schemaSlots: slots })
    is(s.slotOf('record', 'n'), expected, `layouts ${schemaIds}`)
  }
  facts.func.refinements.set('record', { schemaId: 1, schemaIds: [1], schemaSlots: slots })
  is(s.slotOf('record', 'n'), 0, 'one layout: its reader asks the form')
})

test('slot carriers: static brackets share dot access to a slot of BigInts, in a box or in bits', () => {
  const bits = 0x1234567812345678n
  for (const optimize of levels(false, 1, 2, 3)) for (const [observe, raw] of [['', true], ['export const observe = key => table[key]', false]]) {
    const { exports } = jz(`
      const table = {bits: ${bits}n}
      table.bits = ${bits}n
      const high = n => Number((n >> 32n) & 0xffffffffn)
      export const bracket = () => high(table['bits'])
      export const dot = () => high(table.bits)
      ${observe}
    `, { optimize })
    is(ctx.schema.slotBits(ctx.schema.idOf('table'), 'bits'), raw, raw ? 'a slot of BigInts alone holds their bits' : 'one a key of the run reads holds boxes')
    is(exports.bracket(), Number(bits >> 32n), 'bracket reads the value')
    is(exports.dot(), Number(bits >> 32n), 'dot reads the same')
  }
})

const LEVELS = levels(0, 2)

test('slot-hazards: dyn keyed write poisons floor elision', () => {
  const src = `
let sink = 'x'
export let main = () => {
  const o = {x: 1}
  o[sink] = 1.5
  return Math.floor(o.x)
}`
  for (const optimize of LEVELS) is(run(src, { optimize }).main(), 1, `O${optimize}: floor NOT elided`)
})

test('slot-hazards: dyn keyed string write poisons slot NUMBER kind', () => {
  const src = `
let sink = 'x'
export let main = () => {
  const o = {x: 1}
  o[sink] = 'oops'
  return o.x + 1
}`
  for (const optimize of LEVELS) is(run(src, { optimize }).main(), 'oops1', `O${optimize}: concat dispatch kept`)
})

test('slot-hazards: unresolvable-receiver prop write poisons floor elision', () => {
  const src = `
const hit = (q) => { q.x = 1.5 }
export let main = () => {
  const o = {x: 1}
  hit(o)
  hit({y: 2, x: 3, z: 4})
  return Math.floor(o.x)
}`
  for (const optimize of LEVELS) is(run(src, { optimize }).main(), 1, `O${optimize}: floor NOT elided`)
})

test('slot-hazards: compound float assign poisons, compound int assign keeps certainty', () => {
  const float = `
export let main = () => {
  const o = {x: 1}
  o.x += 0.5
  return Math.floor(o.x)
}`
  for (const optimize of LEVELS) is(run(float, { optimize }).main(), 1, `O${optimize}: float += poisons`)
  // `o.n++` / `o.n += 2|0` keep int-certainty via the effective-value synth —
  // value-exact either way, this guards the OBSERVATION (not just the poison)
  const int = `
export let main = () => {
  const o = {n: 1}
  for (let i = 0; i < 3; i++) o.n++
  o.n += 2
  return Math.floor(o.n / 2)
}`
  for (const optimize of LEVELS) is(run(int, { optimize }).main(), 3, `O${optimize}: int compound exact`)
})

// `++o.k` and `o.k++` reach the census as prepare's step `o.k = +1 o.k`: the
// sum with 1, so a counter slot stays integral (a ring index `if (++c.i >= c.n) c.i = 0`).
test('slot-hazards: an increment of a slot keeps it integral', () => {
  const src = `const c = { i: 0, n: 7, buf: new Float64Array(7) }
export let run = (reps) => { let s = 0; for (let r = 0; r < reps; r++) { s += c.buf[c.i]; c.buf[c.i] = r * 0.5; if (++c.i >= c.n) c.i = 0 } return s + c.i++ }`
  // (the module keeps its counter and its buffer between calls: a host module of its own a level)
  for (const optimize of LEVELS) is(run(src, { optimize }).run(40), oracle(src).run(40), `O${optimize}`)
  compileInProcess(src, { optimize: 2 })
  const sid = ctx.schema.list.findIndex(l => l.join() === 'i,n,buf')
  ok(ctx.schema.slotRungs.get(sid)?.[0] >= 1, 'the counter slot is integral')
})

test('slot-hazards: plain string write clashes the literal NUMBER kind', () => {
  const src = `
let sink2 = ''
export let main = () => {
  const o = {x: 1}
  o.x = 'oops' + sink2
  return o.x + 1
}`
  for (const optimize of LEVELS) is(run(src, { optimize }).main(), 'oops1', `O${optimize}: concat dispatch kept`)
})

test('slot-hazards: const-JSON float into a literal-shared sid poisons floor elision', () => {
  const src = `
const mk = () => ({x: 1})
export let main = () => {
  const o = JSON.parse('{"x":1.5}')
  const p = mk()
  return Math.floor(o.x) + p.x
}`
  for (const optimize of LEVELS) is(run(src, { optimize }).main(), 2, `O${optimize}: floor(1.5) NOT elided`)
})

test('slot-hazards: §21 counter-example — computed-key write through an untyped param still poisons the slot KIND (pointsTo===\'ALL\' load-bearing after the hz→pointsTo swap)', () => {
  // `corrupt`'s `obj[key]=val` has an unresolvable receiver (obj: plain param, no
  // schemaId) AND an unresolvable key (key: plain param, not a literal, not
  // repOf(key)?.intCertain) — collectSlotWriteHazards can name neither a sid nor a prop
  // to scope the hazard to, so it sets pointsTo to the 'ALL' sentinel (was `hz.all =
  // true`) and NOTHING else. If slotVT's gate ever dropped this term (or the
  // product-lattice Slice 6b swap ever left a reader on the old, now-permanently-empty
  // hz.sids), `f.count` downstream of `corrupt(f, 'count', 'oops')` would still answer
  // NUMBER — wrong, since the call really did overwrite that slot with a string — and
  // this test would decode the box's raw pointer bits as a number instead of taking the
  // string concat path. (The second call, of another layout, keeps `obj` unresolved: a
  // parameter every call passes one layout resolves to it.)
  const src = `
class Foo { constructor() { this.count = 0 } }
const corrupt = (obj, key, val) => { obj[key] = val }
export let main = () => {
  const f = new Foo()
  corrupt(f, 'count', 'oops')
  corrupt({ other: 1 }, 'other', 2)
  return f.count + '!'
}`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 'oops!', `O${optimize}: pointsTo==='ALL' still gates the slot-KIND read (concat dispatch, not raw NUMBER arithmetic on a string box)`)

  // Unrelated unknown writes must not invent a uniform nested-object kind.
  compile(src, { optimize: 0 })
  ok(ctx.schema.slotWriteHazards?.pointsTo === 'ALL', 'corrupt receiver is unresolved by the range analysis')
  for (const initial of ['0', '{ q: 0 }']) {
    const chainSrc = src.replace('const f = new Foo()', `const f = new Foo()\n  const r = { p: ${initial} }\n  r.p = { q: 1 }`)
    compile(chainSrc, { optimize: 0 })
    const rSid = ctx.schema.list.findIndex(props => props?.length === 1 && props[0] === 'p')
    const qSid = ctx.schema.list.findIndex(props => props?.length === 1 && props[0] === 'q')
    ok(rSid >= 0 && qSid >= 0, 'nested schemas registered')
    const child = ctx.schema.chainSid(['.', 'r', 'p'], name => name === 'r' ? rSid : null)
    is(child, initial === '0' ? null : qSid, `${initial}: chain follows all values stored in the slot`)
  }
})

test('slot-hazards: strict-i32 lattice range edges stay f64 (level 1, not 2)', () => {
  // A slot fed by integral-but-not-int32 producers must NOT take the raw i32
  // load route: 3e9 exceeds int32 (i32.trunc_sat would saturate to 2^31-1),
  // `>>> 0` of a negative is a uint32 above 2^31. Value pins prove no
  // saturation; the census check pins the lattice verdicts themselves —
  // including `%` and unary minus, the -0-capable producers (their runtime -0
  // is already normalized upstream by jz's int arithmetic lowering, so only
  // the level verdict is observable here).
  // Records flow through an array so the literal survives scalarization and
  // the schema is a real runtime shape (a fully-SROA'd literal has no slots).
  const src = `
let five = 5
const rows = []
for (let i = 0; i < 4; i++)
  rows.push({ big: 3000000000 - i, u: (-5 | 0) >>> 0, m: (0 - five) % 5, n: -(five - 5), s: five & 7 })
export let main = () => {
  let out = ''
  for (let i = 0; i < rows.length; i++) {
    const o = rows[i]
    if (i === 0) out = (o.big + 1) + ',' + o.u + ',' + o.s
  }
  return out
}`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), '3000000001,4294967291,5', `O${optimize}: no i32 saturation`)
  // Level verdicts via the compiler's schema state: only the bitwise slot is strict.
  compile(src, { optimize: 2 })
  const arr = [...ctx.schema.slotRungs.values()].find(a => a.length === 5)
  ok(arr, 'census ran on the 5-slot schema')
  is(arr.map(rung => rung === 3).join(','), 'false,false,false,false,true', 'only the & slot is a word')
})

test('slot-hazards: strict-i32 slots load raw i32 on the immutable kernel', () => {
  // The immutable-update kernel's slots are strict (bitwise/int32-literal
  // writes through the optimistic fixpoint): the structInline carrier then
  // packs the elements into raw i32 cells (inlineCellI32) — field reads are
  // bare `i32.load`, zero trunc_sat/convert in the inner loop, and the
  // ternary locals declare i32.
  const src = `
const step = (ps) => {
  let sum = 0
  for (let it = 0; it < 8; it++)
    for (let i = 0; i < 64; i++) {
      const p = ps[i]
      const nx = (p.x + p.vx) | 0
      const hitX = nx < 0 || nx > 1023
      const x = hitX ? p.x : nx, vx = hitX ? -p.vx | 0 : p.vx
      ps[i] = { x: x, vx: vx }
      sum = (sum + x) | 0
    }
  return sum
}
const init = () => {
  const ps = []
  let s = 0x1234abcd | 0
  for (let i = 0; i < 64; i++) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5
    const vx = ((s >>> 4) & 15) - 8
    ps.push({ x: (s >>> 12) & 1023, vx: (vx === 0 ? 1 : vx) | 0 })
  }
  return ps
}
export let main = () => step(init())`
  // `main` releases what it made as it returns, so its call of `step` is one watr inlines: the kernel is read
  // before watr.
  const wat = compile(src, { wat: true, optimize: { level: 'speed', watr: false } })
  const stepBody = wat.split('(func ').filter(c => /^\$step(?:\$s\d+)*\s/.test(c)).join('(func ')
  // A checked cursor may retain the undefined box before projection. It is
  // the numeric slots and their consumers that must stay on the word path.
  ok(stepBody && !/\(local \$(?:sum|it|i|nx|hitX|x|vx) f64\)/.test(stepBody),
    'numeric kernel locals stay integral after local-slot reuse')
  const loop = stepBody.slice(stepBody.indexOf('(loop'))
  ok(/i32\.load/.test(loop), 'packed cells: slot reads are bare i32.load')
  ok(!/trunc_sat/.test(loop), 'no f64→i32 conversion left in the kernel loop')
  const exportsJs = oracle(src)
  is(run(src, { optimize: 'speed' }).main(), exportsJs.main(), 'bit-matches plain JS')
})

test('slot-hazards: miss-capable reads keep their undefined guards (no sentinel fold)', () => {
  const src = `
const cache = new Map()
const compute = (k) => k * 2 + 1
let computes = 0
export let memo = (k) => {
  let v = cache.get(k)
  if (v !== undefined) return v
  computes = computes + 1
  v = compute(k)
  cache.set(k, v)
  return v
}
export let count = () => computes`
  for (const optimize of LEVELS) {
    const { memo, count } = run(src, { optimize })
    is(memo(3) + memo(3) + memo(4), 7 + 7 + 9, `O${optimize}: values exact`)
    is(count(), 2, `O${optimize}: second memo(3) HIT the cache (guard not folded)`)
  }
})

test('slot-hazards: shaped-parser sids keep sample kinds (json fast path intact)', () => {
  // The kind-safe refinement: a shaped JSON.parse must not fall back to
  // __to_num-per-field reads. Structural pin: the walk function's field
  // arithmetic on shaped records emits NO __to_num when kinds are observed.
  const src = `
const SHAPE = '{"id":1,"qty":2,"price":3.5}'
export let main = (n) => {
  let t = 0
  for (let i = 0; i < n; i++) {
    const r = JSON.parse(SHAPE)
    t += r.qty * r.price + r.id
  }
  return t
}`
  const wat = compile(src, { wat: true, optimize: 2 })
  const m = wat.split('(func ').find(c => /^\$main\b/.test(c)) || ''
  ok(!/call \$__to_num/.test(m), 'shaped record field reads pay no __to_num')
  is(run(src, { optimize: 2 }).main(4), 4 * (2 * 3.5 + 1), 'value exact')
})

// A field is read by its place only where the receiver's own layouts are known to have it there: once one that no
// layout was known of was read by where the layouts that do name the field have it, and an object of another layout
// read (and wrote) a foreign slot.
test('slot-hazards: an object without the property reads undefined and takes a store beside its slots', () => {
  const src = `
const mk = () => { const a = []; a.push({ x: 41, y: 2 }); return a }
const other = () => { const b = []; b.push({ z: 3, w: 4, q: 5 }); return b }
const rd = (ps) => { const p = ps[0]; return p.x }
const wr = (ps) => { const p = ps[0]; p.x = 99 }
export let main = () => {
  const missing = rd(other()) === undefined ? 1 : 0   // JS: undefined, not z
  const hit = rd(mk())                                 // 41
  const o = other()
  wr(mk())
  wr(o)                                                // JS: expando x, z untouched
  const t = o[0]
  return (hit * 1000 + missing * 100 + t.z * 10 + (t.x === 99 ? 1 : 0)) | 0   // 41131
}`
  for (const optimize of LEVELS) {
    const exportsJs = oracle(src)
    is(run(src, { optimize }).main(), exportsJs.main(), `O${optimize}: cross-schema prop read/write JS-exact`)
  }
})

test('slot-hazards: a value of two layouts that have the field in one place is read there', () => {
  const src = `
const mk = () => { const a = []; a.push({ tag: 7, u: 1 }); return a }
const other = () => { const b = []; b.push({ tag: 9, v: 2 }); return b }
const use = (ps) => ps[0].tag
export let main = () => (use(mk()) * 10 + use(other())) | 0`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 79, `O${optimize}: both layouts`)
  ok(!/__dyn_get|__hash_get/.test(compile(src, { wat: true, optimize: 2 })), 'by its place')
})

// Cross-function bare-name binding collision (the kernel-fragility episodes'
// TRUE root, three times manifested): layouts were once kept in one table of
// the program under BARE NAMES, so one function's `const site = {…}` literal
// resolved ANOTHER function's same-named binding (a for-of binding, a param, a
// non-literal decl) through the literal's layout: a RAW fixed-slot load at a
// foreign offset, no guard, no dyn fallback, at EVERY optimize level (the
// self-compile kernel's rest-spec read `site.callee` off the wrong slot when an
// unrelated pass added a differently-ordered literal). A layout is its
// binding's, as the summary says it (module/schema.js idOf).
test('slot-hazards: literal decl in one function must not type another function\'s for-of binding', () => {
  const src = `
const use = (arr) => { let s = 0; for (const site of arr) s += site.callee; return s }
const mk = () => { const a = []; a.push({ callee: 5, argList: 1, callerFunc: 2, node: 3 }); return a }
const other = () => { const site = { argList: 9, callerFunc: 8, node: 7, callee: 6 }; return site.node }
export let main = () => use(mk()) + other()`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 12, `O${optimize}: for-of binding reads its own layout`)
})

test('slot-hazards: literal decl in one function must not type another function\'s param', () => {
  const src = `
const use = (site) => site.callee
const mk = () => ({ callee: 5, argList: 1, callerFunc: 2, node: 3 })
const other = () => { const site = { argList: 9, callerFunc: 8, node: 7, callee: 6 }; return site.node }
export let main = () => use(mk()) + other()`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 12, `O${optimize}: param reads its own layout`)
})

test('slot-hazards: binding-order independence + own-function devirt survives the bar', () => {
  // Literal decl FIRST (binds vars before the collision arrives) — the census
  // must bar retroactively; and `other`'s own read stays value-exact through
  // its per-function rep (barring gates only the module-global name channel).
  const src = `
const other = () => { const site = { argList: 9, callerFunc: 8, node: 7, callee: 6 }; return site.node * 10 + site.callee }
const use = (arr) => { let s = 0; for (const site of arr) s += site.callee; return s }
const mk = () => { const a = []; a.push({ callee: 5, argList: 1, callerFunc: 2, node: 3 }); return a }
export let main = () => other() * 100 + use(mk())`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 7605, `O${optimize}: 76*100 + 5`)
})

test('slot-hazards: unique-bound literal name keeps the vars-channel devirt', () => {
  // No collision: a single-function literal binding compiles `cfg.mode` through
  // the schema slot (no dyn dispatcher for the read).
  const src = `
export let main = () => { const cfg = { mode: 3, bias: 4 }; return cfg.mode + cfg.bias }`
  const wat = compile(src, { wat: true, optimize: 2 })
  const m = wat.split('(func ').find(c => /^\$main\b/.test(c)) || ''
  ok(!/__dyn_get/.test(m), 'unique literal binding stays slot-resolved')
  is(run(src, { optimize: 2 }).main(), 7, 'value exact')
})

test('slot-hazards: plain catch binding must not resolve through a foreign literal', () => {
  // Plain `catch (site)` never passes through prepDecl — it censuses directly;
  // pre-fix it read the colliding literal's slot 3 (37) instead of slot 0.
  const src = `
const use = () => {
  try { throw { callee: 5, argList: 1, callerFunc: 2, node: 3 } }
  catch (site) { return site.callee }
}
const other = () => { const site = { argList: 9, callerFunc: 8, node: 7, callee: 6 }; return site.node }
export let main = () => use() * 10 + other()`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 57, `O${optimize}: catch binding reads the thrown object's layout`)
})

test('slot-hazards: non-literal decl init + shaped reassignment reads the init value first', () => {
  // The declaration's value is a source of the name's layout as the later
  // assignment's literal is (once `before` read that literal's slot: 59).
  const src = `
const mk = () => ({ x: 5, y: 2 })
export let main = () => {
  let o = mk()
  const before = o.x
  o = { y: 9, x: 6 }
  return before * 10 + o.x
}`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 56, `O${optimize}: read before reassignment sees mk()'s layout`)
})

test('slot-hazards: param + shaped reassignment reads the caller value first', () => {
  // Same class through a param binding: the caller's arg is the unseen source.
  const src = `
const use = (o) => { const before = o.x; o = { y: 9, x: 6 }; return before * 10 + o.x }
export let main = () => use({ x: 5, y: 2 })`
  for (const optimize of LEVELS)
    is(run(src, { optimize }).main(), 56, `O${optimize}: param read before reassignment exact`)
})

test('slot-hazards: unrelated same-named param must not deopt another function\'s binding (rename invariance)', () => {
  // Owner-scoped census: `use`'s param `o` and `other`'s assignment-bound `o`
  // are different bindings — the bare-name poison here was a measured 1.57×
  // SIZE cliff (rename-dependent codegen). Same-length rename must be
  // byte-count-identical, and the shared name must compile to the LEAN form.
  const jzc = compile
  const A = `
const use = (o) => o.x
const other = () => { let o; o = { x: 1 }; return o.x + use({ x: 2 }) }
export let main = () => other()`
  const B = A.replace('(o) => o.x', '(p) => p.x')
  const sa = jzc(A, { optimize: 2 }).length, sb = jzc(B, { optimize: 2 }).length
  is(sa, sb, 'same-length param rename does not change output size')
  for (const optimize of LEVELS) is(run(A, { optimize }).main(), 3, `O${optimize}: values exact`)
  // Second placement (the audit's 4× case): a CALLED use + a sibling local.
  // Locals no longer publish into the module vars map, so both spellings take
  // the lean scalar-replaced form — byte-identical AND free of the generic-+
  // string machinery the pessimistic path pulled.
  const C = `
const use = (o) => o.x
const other = () => { let o; o = { x: 1 }; return o.x }
export let main = () => use({ x: 5 }) + other()`
  const D = C.replace('(o) => o.x', '(p) => p.x')
  const sc = jzc(C, { optimize: 2 }).length, sd = jzc(D, { optimize: 2 }).length
  is(sc, sd, 'called-use placement: rename does not change output size')
  ok(!/__str_concat/.test(jzc(D, { optimize: 2, wat: true })), 'renamed variant stays lean (no generic-+ string arm)')
  for (const optimize of LEVELS) {
    is(run(C, { optimize }).main(), 6, `O${optimize}: C values exact`)
    is(run(D, { optimize }).main(), 6, `O${optimize}: D values exact`)
  }
})

test('slot-hazards: object-literal param default must not type supplied arguments', () => {
  // The default shape holds only on the omitted-arm; a caller's
  // differently-ordered object stores x elsewhere — the unconditional
  // default-schema install read the default's slot (6 → 9 at every tier).
  const src = `
const f = (o = { x: 1, y: 2 }) => o.x
export let omitted = () => f()
export let supplied = () => f({ y: 9, x: 6 })`
  for (const optimize of LEVELS) {
    const e = run(src, { optimize })
    is(e.omitted(), 1, `O${optimize}: omitted arg takes the default's layout`)
    is(e.supplied(), 6, `O${optimize}: supplied arg reads its OWN layout`)
  }
})

test('slot-hazards: a parameter the body reassigns keeps its caller\'s value in the census', () => {
  // The census read each body's definitions against the current function's
  // parameters, not the body's own: `v`, given 1 or 2 on a path, was an
  // integer, and `q.w` truncated the caller's 7.5 to 7 (at O0, where the
  // census reads a function the emitter has not entered).
  const src = `
const one = (v, k) => { if (k > 0) v = 1; let q = { w: v }; return q.w }
const two = (v, k) => { if (k > 1) v = 2; let q = { w: v }; return q.w * 2 }
export let main = (k, n) => [one(n, k), two(n, k)]`
  const want = oracle(src).main
  for (const optimize of LEVELS) for (const args of [[0, 7.5], [1, 7.5], [2, 7.5]])
    is(run(src, { optimize }).main(...args), want(...args), `O${optimize}: main(${args})`)
})

// A store in a closure writes the slot its maker's literal made: a callback a
// factory returns sets `p.o = 0.25` on `{ g: 0.5, o: 0 }`, and a function it
// hands `p` to read the slot as an integer, truncated to 0.
test('slot-hazards: a closure store poisons the integer census of its maker literal', () => {
  const src = `function gain (d, p) { for (let i = 0; i < d.length; i++) d[i] = d[i] * p.g + p.o; return d }
    const make = () => { const p = { g: 0.5, o: 0 }; return (d, g) => { p.g = g; p.o = 0.25; gain(d, p); return d[0] } }
    const cb = make()
    export let f = (n, g) => { const d = new Float64Array(n).fill(2); const r = cb(d, g); return r * 1000 + d[n - 1] }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const [n, g] of [[1, 0.5], [3, -2]]) is(f(n, g), js.f(n, g), `f(${n}, ${g}) at ${optimize}`)
  }
})

const slotLevels = (src, keys, optimize = 2) => {
  compileInProcess(src, { optimize })
  const sid = ctx.schema.list.findIndex(l => l.join() === keys)
  return ctx.schema.slotRungs.get(sid) ?? []
}

// A parameter narrowing pins to one layout (`step(ch, v)`, every call passing
// the record `make` builds) writes that layout's slots: the census reads its
// stores as it reads a local's, where it once took them for stores through an
// unknown receiver and poisoned the names everywhere.
test('slot-hazards: stores through a parameter of one layout are the census\'s own', () => {
  const src = `const make = () => ({ k: 10, s: 0 })
function step(ch, v) { if (ch.k > 0 && v < 3) ch.k--; else if (v > 7) ch.k++; ch.s = (ch.s + v) | 0; return ch.k }
export let f = (n) => { const ch = make(); let t = 0; for (let i = 0; i < n; i++) t += step(ch, i % 11); return t + ch.s }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) for (const n of [0, 30, 500]) is(run(src, { optimize }).f(n), js.f(n), `O${optimize} f(${n})`)
  const [k, s] = slotLevels(src, 'k,s')
  ok(k >= 1, 'the stepped slot is integral')
  is(s, 3, 'the `| 0` slot is an int32')
  // the same parameter storing a fraction: observed, not lost
  const frac = `const make = () => ({ x: 1 })
function set(o, v) { o.x = v * 0.5 }
export let f = (v) => { const o = make(); set(o, v); return Math.floor(o.x) }`
  for (const optimize of LEVELS) is(run(frac, { optimize }).f(3), 1, `O${optimize}: floor NOT elided`)
  is(slotLevels(frac, 'x', { level: 2, sourceInline: false })[0], 0, 'the fraction poisons the slot')
  // and a computed key through it poisons the layout it resolves to
  const keyed = `class Foo { constructor() { this.count = 0 } }
const corrupt = (obj, key, val) => { obj[key] = val }
export let main = () => { const f = new Foo(); corrupt(f, 'count', 'oops'); return f.count + '!' }`
  for (const optimize of LEVELS) is(run(keyed, { optimize }).main(), 'oops!', `O${optimize}: the keyed store reaches the slot`)
})

// An array a program fills a slot at a time (`new Array(n)`, whose holes the
// summary cannot rule out) holds one layout's records: a record read from it
// writes that layout's slots (`const ch = chans[c]; ch.k--`, bench/decode-tta's
// channels), and a hole's read throws at the store instead of writing anything.
test('slot-hazards: stores through an element of an array of one layout\'s records are the census\'s own', () => {
  const src = `const make = () => ({ k: 10, s: 0 })
export let f = (n, m) => {
  const chans = new Array(m)
  for (let c = m - 1; c >= 0; c--) chans[c] = make()
  let t = 0
  for (let i = 0; i < n; i++) {
    const ch = chans[i % m]
    if (ch.k > 0 && i % 5 < 2) ch.k--
    else if (i % 7 > 4) ch.k++
    ch.s = (ch.s + i) | 0
    t = t + (ch.s >> ch.k) | 0
  }
  return t + chans[0].s
}`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3, 'speed')) for (const [n, m] of [[0, 1], [30, 2], [500, 3]]) is(run(src, { optimize }).f(n, m), js.f(n, m), `${optimize}: f(${n}, ${m})`)
  const [k, s] = slotLevels(src, 'k,s')
  ok(k >= 1, 'the stepped slot is integral')
  is(s, 3, 'the `| 0` slot is an int32')
  // what such a record stores is observed, not lost: a fraction, an integer past a word, a hole's throw
  const wide = `const make = () => ({ x: 1 })
export let f = (v, m, at) => { const a = new Array(m); for (let i = m - 1; i >= 0; i--) a[i] = make(); const o = a[at]; o.x = v; return o.x << 1 }`
  const wjs = oracle(wide)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const { f } = run(wide, { optimize })
    for (const v of [3, 1.5, 2 ** 32 + 3, -0.5]) is(f(v, 2, 1), wjs.f(v, 2, 1), `${optimize}: ${v} stored through a record`)
    let threw = false
    try { f(1, 2, 2) } catch { threw = true }
    ok(threw, `${optimize}: a hole's store throws`)
  }
})

// A literal's field initialized from a typed read the summary proves hits (an
// index a fixed length holds, a view of literal ends sized off its array)
// holds that element: integral, as every later store keeps it.
test('slot-hazards: a field initialized by a read that hits is integral', () => {
  const src = `const A = new Uint32Array(41)
for (let i = 0; i < 32; i++) A[i] = (1 << i) >>> 0
const B = A.subarray(4)
const mk = () => ({ a: A[10], b: B[10], c: B[40] })
function step(o, v) { o.a = (o.a + v - (o.a >>> 4)) >>> 0; o.b = (o.b + v - (o.b >>> 4)) >>> 0; return o.a + o.b }
export let f = (n) => { const o = mk(); let s = 0; for (let i = 0; i < n; i++) s = (s + step(o, i & 1023)) | 0; return s + (o.c === undefined ? 1 : 0) }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) for (const n of [1, 300]) is(run(src, { optimize }).f(n), js.f(n), `O${optimize} f(${n})`)
  const [a, b, c] = slotLevels(src, 'a,b,c')
  ok(a >= 1, 'a read inside the fixed length')
  ok(b >= 1, 'a read inside the view of 37')
  is(c, 1, 'a read past the view misses: an integer where it is finite, no word')
  is(ctx.summary.typedLenOf('B'), 37, 'the view spans 41 - 4 elements')
})

// A field every store of which is a word of either sign (`>>> 0` beside `| 0`,
// bench/decode-tta's `ch.sum0 = ch.sum0 + v - (ch.sum0 >>> 4) >>> 0`) is an integer from
// -2^31 to 2^32 - 1: its ToInt32 is its low word with no test of its range, and a sum of
// such under ToInt32 adds words. A word field read past its receiver's test stays a word.
test('slot-hazards: a field of words of either sign is read as its low word', () => {
  const round = (step, n = 'n', k = 'k') => `const make = () => ({ e: 0, s: 16, p: 0 })
const chans = new Array(2)
for (let c = 0; c < 2; c++) chans[c] = make()
export let f = (n, k) => { let t = 0
  for (let i = 0; i < ${n}; i++) { const ch = chans[i & 1], v = (i * ${k} | 0) + (ch.e >> 2) | 0
    ${step}; ch.e = v; ch.p = v + ((ch.p << 5) - ch.p >> 5) | 0; t = t + (ch.p ^ ch.s) | 0 }
  return t + chans[0].s / 3 + chans[1].s }`
  const calls = [[0, 1], [50, 7], [4000, 0x9E3779B1], [4001, 0x7FFFFFFF]]
  const agrees = (src, list, at = calls) => {
    const host = oracle(src), js = at.map(([n, k]) => host.f(n, k))
    for (const optimize of list) { const { f } = run(src, { optimize }); at.forEach(([n, k], i) => is(f(n, k), js[i], `${optimize}: f(${n}, ${k})`)) }
  }
  const src = round('ch.s = ch.s + v - (ch.s >>> 4) >>> 0')
  agrees(src, levels(0, 2, 3, 'speed', 'size'))
  is(slotLevels(src, 'e,s,p').join(), '3,2,3', 'a word, a word of either sign, a word')
  // (a round of no Number parameter: what is left to truncate is the fields)
  for (const optimize of [2, 'speed']) {
    const text = compile(round('ch.s = ch.s + v - (ch.s >>> 4) >>> 0', '64', '37'), { optimize, wat: true }), body = text.slice(text.indexOf('(export "f")'))
    ok(!/i64\.const 1075\b|f64\.ne\b|f64\.trunc\b/.test(body.slice(0, body.indexOf('\n  (func '))), `${optimize}: no field's range is tested`)
  }
  // a store past either word is an integer and no more: its range is tested as before
  const past = round('ch.s = ch.s * 3 + (v & 7)')
  agrees(past, levels(0, 2, 3, 'speed'), [[0, 1], [9, 7], [28, 0x9E3779B1]])
  is(slotLevels(past, 'e,s,p')[1], 1, 'a product is integral')
  // -0 is no word of either sign: a float reader divides by it
  const zero = `const o = { s: -0 }
export let f = (v, k) => { const r = 1 / o.s; o.s = v * k >>> 0; return r + (o.s >>> 1) }`
  agrees(zero, levels(0, 2, 3, 'speed'), [[3, 5], [70000, 70000]])
  is(slotLevels(zero, 's')[0], 1, '-0 beside words is integral')
  // an array's elements of a wider integer hull are leaves of the same ring
  const elems = `export let f = (n, k) => { const a = new Array(8); for (let i = 0; i < 8; i++) a[i] = (i * k) >>> 0
  let t = 0; for (let i = 0; i < n; i++) t = t + a[i & 7] | 0; return t + a[3] }`
  agrees(elems, levels(0, 2, 3, 'speed'))
})

// A record an array's element passes may be missing (`step(cs[i & 1], v)`):
// its read throws there, so a field it reads is its layout's slot, an integer
// key where every store keeps one, the index's integrality test gone.
test('slot-hazards: a field of a receiver that may be missing is its layout\'s slot', () => {
  const src = `const T = new Int32Array(40)
for (let i = 0; i < 40; i++) T[i] = i * 3
function step(ch, v) {
  if (ch.k > 0 && v < T[ch.k]) ch.k--
  else if (v > T[ch.k + 1]) ch.k++
  return ch.k
}
export let f = (n) => {
  const cs = new Array(2)
  for (let c = 0; c < 2; c++) cs[c] = { k: 10 }
  let s = 0
  for (let i = 0; i < n; i++) s += step(cs[i & 1], (i * 37) % 120)
  return s
}`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) for (const n of [0, 7, 400]) is(run(src, { optimize }).f(n), js.f(n), `O${optimize} f(${n})`)
  const text = compile(src, { optimize: { level: 2, watr: false }, wat: true })
  ok(!/f64\.convert_i64_s/.test(funcWat(text, 'step')), 'the key needs no integrality test')
})

// A table of the program kept a layout by each name, of the literals `=` gave it: a sum and a step said nothing, a function
// of an imported module above the declaration spoke of a name nobody read, a literal's spread was left out of its layout, or
// left the literal out. What a name holds is the summary's to say (test/rebound-names-population.js asks every way).
test('slot-hazards: a name given a value of another layout is read for what it holds', () => {
  const rows = [
    ['a sum', "let X = { K: 'a', L: 2 }\nconst w = () => { X += '!' }\nexport const f = () => { const a = X.K; w(); return a + ',' + X.K + ',' + X.length }"],
    ['a step', "let X = { K: 'a', L: 2 }\nconst w = () => { X++ }\nexport const f = () => { w(); return X.K + ',' + X }"],
    ['a function above it, in a module', "import { w, r } from './a.js'\nexport const f = () => { const a = r(); w(); return a + ',' + r() }", 'a,c',
      { './a.js': "export function w() { X = { J: 1, K: 'c' } }\nexport const r = () => X.K\nlet X = { K: 'a', L: 2 }" }],
    ['a variable of a block, in a module', "import { w, r } from './a.js'\nexport const f = () => { const a = r(); w(); return a + ',' + r() }", 'a,undefined',
      { './a.js': "export let w, r\n{ let X = { K: 'a', L: 2 }; w = () => { X = 5 }; r = () => X.K }" }],
    ['a pattern over a spread', "const g = (o) => { const { K, L } = { ...o, K: 1, L: 2 }; return K + ',' + L }\nexport const f = () => g({ x: 7, y: 8 }) + ';' + g({ L: 5, y: 8 })"],
    ['a spread, then none', "let X\nconst r = () => X.K, mk = (n) => ({ M: n, K: 0 })\nX = { ...mk(3), K: 1 }\nconst a = r()\nX = { K: 5, L: 6 }\nexport const f = () => a + ',' + r()"],
  ]
  for (const [label, src, want, modules] of rows) for (const optimize of levels(0, 2, 'speed'))
    is(run(src, { optimize, ...(modules && { modules }) }).f(), want ?? oracle(src).f(), `${label}, at ${optimize}`)
})
