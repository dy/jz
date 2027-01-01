// Allocation pins: a program measures its own heap through `__heap_mark()`
// around a loop, so a shape that must allocate nothing per iteration is
// pinned at zero bytes in the compiled output, at every level. The arena
// keeps everything until the session ends, so a per-call allocation in the
// runtime's ABI or in a closure's prologue is a leak the self-compile pays
// on its own hot paths (a query view, a dynamic method call).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, stressed } from './_matrix.js'
import { firstRefs, extractParams, classifyParam, collectParamName, collectParamNames } from '../src/ast.js'
import { findFreeVars } from '../src/compile/analyze-scans.js'
import { numHashLiteral } from '../module/collection.js'
import { oracle, jz, compile } from './util.js'
import { offset } from '../interop.js'

const measure = (body, calls = 1000, warm = 10) => {
  const src = `${body}
export let probe = (n) => { const h0 = __heap_mark(); let s = 0; for (let i = 0; i < n; i++) s += run(i); return __heap_mark() - h0 + (s > 1e300 ? 1 : 0) }`
  const out = {}
  for (const optimize of levels(0, 1, 2)) {
    const ex = jz(src, { optimize, memory: 256 }).exports
    ex.probe(warm)   // warm: first-time growth of caches is not the per-call cost
    out[optimize] = ex.probe(calls) / calls
  }
  return out
}
const zero = (out, what) => { for (const level in out) is(out[level], 0, `${what} allocates ${out[level]} bytes per call at O${level}`) }

test('allocation: collection replacement at the growth threshold preserves its table', () => {
  const collisions = []
  for (let i = 1; collisions.length < 25; i++) if ((numHashLiteral(i) & 31) === 0) collisions.push(i)
  const source = `const collisionKeys = ${JSON.stringify(collisions)}, object = {}, mixedKeys = [NaN, -0, 'long string key', 7n, object, undefined, null, false]
    let m = new Map(), s = new Set(), keys = collisionKeys, count = 0
    export function init(n, mixed) {
      m = new Map(); s = new Set(); keys = mixed ? mixedKeys : collisionKeys; count = n
      for (let i = 0; i < n; i++) { m.set(keys[i], i); s.add(keys[i]) }
    }
    export function replace(rounds) {
      const start = __heap_mark()
      for (let r = 0; r < rounds; r++) for (let i = count - 1; i >= 0; i--) {
        if (m.set(keys[i], i + rounds) !== m || s.add(keys[i]) !== s) throw new Error('identity')
      }
      return __heap_mark() - start
    }
    export function append() {
      const start = __heap_mark(), key = keys[count]
      m.set(key, count); s.add(key); count++
      return __heap_mark() - start
    }
    export function remove() { if (count) { const key = keys[0]; m.delete(key); s.delete(key) } }
    export function state() {
      const values = [], setValues = []
      for (const value of m.values()) values.push(value)
      for (const key of s) setValues.push(m.get(key))
      return JSON.stringify([m.size, s.size, values, setValues])
    }`
  // A table of `cap` buckets holds half of them less one, or three in four in
  // compact collections and at the size tier (layout.js ordEntries): the key
  // after the ones that fill it grows the table.
  const usable = (cap, dense) => dense ? cap - (cap >> 2) - 1 : (cap >> 1) - 1
  for (const level of levels(0, 1, 2, 3, 'size')) for (const floor of [2, 8]) for (const compact of [false, true]) {
    const dense = compact || level === 'size'
    const full = (n) => { let cap = floor; while (usable(cap, dense) < n) cap <<= 1; return usable(cap, dense) === n }
    const e = jz(source, { optimize: { level, collectionInitCap: floor }, _compactCollections: compact }).exports
    const ref = oracle(source.replaceAll('__heap_mark()', '0'))
    for (const [n, mixed] of [[0, 0], [2, 0], [3, 0], [5, 0], [6, 0], [11, 0], [12, 0], [23, 0], [24, 0], [6, 1], [6, 1], [0, 0], [6, 0]]) {
      e.init(n, mixed); ref.init(n, mixed)
      for (const rounds of [0, 1, 3, 1]) {
        is(e.replace(rounds), 0, `O${level} floor=${floor} compact=${compact}, size=${n}: replacements allocate nothing`)
        ref.replace(rounds)
        is(e.state(), ref.state(), 'replacement keeps size, key identity and insertion order')
      }
      const growth = e.append(); ref.append()
      if (full(n)) ok(growth > 0, 'a new key at the threshold still grows')
      else is(growth, 0, 'a new key below the threshold takes a free entry')
      is(e.state(), ref.state(), 'new-key insertion retains every collision-chain entry')
      e.remove(); ref.remove(); e.replace(2); ref.replace(2)
      is(e.state(), ref.state(), 'delete and reinsert retain their new insertion order')
    }
  }
})

test('allocation: dictionary replacement and fused updates reuse threshold slots', () => {
  const source = `const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm']
    export function replace(n, rounds, fused) {
      const d = {}
      for (let i = 0; i < n; i++) d[keys[i]] = i
      const start = __heap_mark()
      for (let r = 0; r < rounds; r++) for (let i = n - 1; i >= 0; i--) {
        if (fused) d[keys[i]]++
        else d[keys[i]] = i + rounds
      }
      const used = __heap_mark() - start
      let sum = 0
      for (let i = 0; i < n; i++) sum += d[keys[i]]
      d[keys[n]] = 91
      return [used, sum, d[keys[n]], n ? d[keys[0]] : -1]
    }`
  const ref = oracle(source.replaceAll('__heap_mark()', '0'))
  for (const level of levels(0, 1, 2, 3, 'size')) for (const compact of [false, true]) {
    const ex = jz(source, { optimize: { level, hashSmallInitCap: 2 }, _compactCollections: compact }).exports
    for (const n of [0, 2, 3, 6, 12, 6, 0]) for (const rounds of [0, 1, 3]) for (const fused of [0, 1]) {
      is(ex.replace(n, rounds, fused), ref.replace(n, rounds, fused), `O${level} compact=${compact}: dictionary size=${n}, rounds=${rounds}, fused=${fused}`)
    }
  }
})

test('allocation: a growable private dictionary updates existing slots without rehashing', () => {
  const source = `export function count(n, rounds) {
    const keys = [], d = {}
    for (let i = 0; i < n; i++) {
      keys.push('key' + i)
      const k = keys[i]; d[k] = (d[k] | 0) + 1
    }
    const start = __heap_mark()
    for (let r = 0; r < rounds; r++) for (let i = 0; i < keys.length; i++) {
      const k = keys[i]; d[k] = (d[k] | 0) + 1
    }
    const used = __heap_mark() - start
    let sum = 0
    for (let i = 0; i < keys.length; i++) sum += d[keys[i]] | 0
    keys.push('tail')
    const k = keys[n]; d[k] = (d[k] | 0) + 1
    return [used, sum, d[k] | 0]
  }`
  ok(/call \$__hash_slot_eph\b/.test(compile(source, { wat: true, optimize: { level: 3, watr: false } })), 'the changing key domain uses the growable private probe')
  const ref = oracle(source.replaceAll('__heap_mark()', '0'))
  for (const level of levels(0, 1, 2, 3, 'size')) for (const compact of [false, true]) {
    const ex = jz(source, { optimize: { level, hashSmallInitCap: 2 }, _compactCollections: compact }).exports
    for (const n of [0, 2, 3, 6, 12, 6, 0]) for (const rounds of [0, 1, 3]) {
      is(ex.count(n, rounds), ref.count(n, rounds), `O${level} compact=${compact}: private size=${n}, rounds=${rounds}`)
    }
  }
})

test('allocation: full tiny collections reuse healed slots after reset', () => {
  const source = `const m = new Map(), s = new Set()
    let keys = []
    export function fill(round, n) {
      keys = []
      for (let i = 0; i < n; i++) {
        const k = 'round-' + round + '-key-' + i
        keys.push(k); m.set(k, i + 1); s.add(k)
      }
      return state()
    }
    export function replace() {
      const start = __heap_mark()
      for (let i = 0; i < keys.length; i++) { m.set(keys[i], i + 1); s.add(keys[i]) }
      return __heap_mark() - start
    }
    export function state() {
      let sum = 0
      for (const key of s) sum += m.get(key)
      return [m.size, s.size, sum]
    }
    export function churn() { return new Float64Array(128).length }`
  for (const level of levels(0, 1, 2, 3, 'size')) for (const compact of [false, true]) {
    const { exports: ex, memory } = jz(source, { optimize: { level, collectionInitCap: 2 }, _compactCollections: compact })
    for (const [round, n] of [[1, 2], [2, 2], [3, 0], [4, 2], [5, 3], [6, 2]]) {
      is(ex.fill(round, n), [n, n, n * (n + 1) / 2], `O${level} compact=${compact}: live keys after healed round=${round}`)
      is(ex.replace(), 0, 'updating a full table needs no new storage')
      memory.reset(); ex.churn()
      is(ex.state(), [0, 0, 0], 'reset removes ephemeral keys before the next probe')
      memory.reset()
    }
  }
})

test('allocation: empty collection iteration needs no snapshot storage', () => {
  const source = `const s = new Set(), m = new Map(), a = [], out = new Set()
    function choose(mode) { return mode === 0 ? s : mode === 1 ? m : a }
    function visit(mode) { for (const value of choose(mode)) out.add(value) }
    export function probe(mode, count) {
      // (the round's first clear of a Set made at start saves its table for the reset, once)
      out.clear()
      const start = __heap_mark()
      for (let i = 0; i < count; i++) { visit(mode); out.clear() }
      return __heap_mark() - start
    }
    export function values(mode, fill) {
      s.clear(); m.clear(); a.length = 0
      if (fill) { s.add(7); m.set('key', 9); a.push(11) }
      return JSON.stringify([...choose(mode)])
    }
    export function copies(mode) {
      const src = choose(mode), first = [...src], second = [...src]
      const keys = src.keys(), other = src.keys()
      first.push(23)
      return JSON.stringify([first, second, keys === other])
    }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const ex = jz(source, { optimize }).exports
    for (const mode of [0, 1, 2]) {
      is(ex.probe(mode, 0), 0)
      is(ex.probe(mode, 1000), 0, `O${optimize}: empty iterable ${mode} allocates nothing`)
      is(ex.values(mode, true), ['[7]', '[["key",9]]', '[11]'][mode])
      is(ex.values(mode, false), '[]')
      is(ex.probe(mode, 1000), 0, 'a cleared collection reuses the empty view')
      is(ex.copies(mode), '[[23],[],false]', 'spread copies and public iterators keep distinct identities')
      is(ex.probe(mode, 1000), 0, 'mutating a spread copy cannot change the internal empty view')
    }
  }
})

test('allocation: private Map entry columns avoid allocating each pair', () => {
  const src=`const m=new Map()
    export function fill(n){m.clear();for(let i=0;i<n;i++)m.set(i,i+1)}
    export function probe(){
      const start=__heap_mark();let s=0
      for(const [k,v] of m)s+=k+v
      const used=__heap_mark()-start
      return [s,used]
    }
    export function count(){
      const start=__heap_mark();let s=0
      for(const pair of m)s+=pair.length
      const used=__heap_mark()-start
      return [s,used]
    }`
  for(const level of levels(0,1,2,3,'size')){
    const ex=jz(src,{optimize:{level,arenaRewind:false,arenaReach:false}}).exports
    for(const n of [0,1,17,100,0]){
      ex.fill(n)
      const [sum,bytes]=ex.probe()
      is(sum,n*n,`${level}: ${n} entries`)
      if(n) ok(bytes<=24*n+40,`${bytes} bytes for two columns, without per-entry arrays`)
      else is(bytes,0,'an empty Map needs no snapshot storage')
      is(ex.count(),[2*n,0],'pair lengths require no snapshot columns')
    }
  }
})

test('allocation: empty builders keep a small reserve and preserve aliases across growth', () => {
  const source = `let a = [], alias = a, previous = a
    export function empty(mode, count) {
      const start = __heap_mark()
      for (let i = 0; i < count; i++) { previous = a; a = mode ? new Array() : []; alias = a }
      return __heap_mark() - start
    }
    export function append(count) {
      for (let i = 0; i < count; i++) a.push(i * 3 - 7)
      return JSON.stringify([a, alias, previous])
    }
    export function holes(count) {
      previous = a; a = new Array(count); alias = a
      a.length = count + 1
      for (let i = 0; i <= count; i++) if (a[i] !== undefined) return 'bad hole'
      a[count] = 31
      return JSON.stringify([a, alias, previous])
    }`
  for (const optimize of levels(0, 1, 2, 3, 'speed')) {
    const ex = jz(source, { optimize }).exports
    for (const mode of [0, 0, 1, 0]) {
      const before = ex.append(0)
      is(ex.empty(mode, 0), 0, 'zero constructions leave the heap unchanged')
      is(ex.append(0), before, 'zero constructions preserve all live arrays')
      const bytes = ex.empty(mode, 40)
      ok(bytes > 0 && bytes <= 40 * 48, `O${optimize}: empty builders retain at most 48 bytes each (${bytes})`)
      is(ex.append(0), '[[],[],[]]', 'empty arrays have no visible reserve elements')
      let values = []
      for (const count of [1, 3, 1, 11, 1, 0]) {
        values.push(...Array.from({ length: count }, (_, i) => i * 3 - 7))
        is(ex.append(count), JSON.stringify([values, values, []]), 'growth preserves aliases and leaves the previous array alone')
      }
      for (const count of [0, 1, 4, 5, 16, 17, 1]) {
        const next = [...Array(count).fill(null), 31]
        is(ex.holes(count), JSON.stringify([next, next, values]), 'reserved and grown holes stay undefined; old arrays survive reuse')
        values = next
      }
    }
  }
})

test('allocation: short numeric strings reclaim formatter scratch', () => {
  zero(measure(`const values = new Float64Array([0, -0, 123.5, -12.5, 123456])
    const run = i => String(values[i % values.length]).length`), 'short decimal formatting')
  zero(measure(`const run = i => String((i % 10000) | 0).length`), 'signed-i32 formatting')
  zero(measure(`const run = i => BigInt(i % 10000).toString(16).length`), 'short BigInt radix formatting')
  zero(measure(`const run = i => (i % 10000).toString(16).length`), 'short Number radix formatting')
})

test('allocation: long numeric strings retain only their final payload', () => {
  for (const [expr, text] of [
    ['String(1234567 + (i & 1))', '1234567'],
    ['String((-2147483648 + (i & 1)) | 0)', '-2147483648'],
    ['BigInt(123456789 + (i & 1)).toString(16)', '75bcd15'],
    ['(123456789 + (i & 1)).toString(16)', '75bcd15'],
  ]) {
    const bytes = (4 + text.length * 2 + 7) & ~7
    const out = measure(`let saved; export const read = () => saved
      const run = i => { saved = ${expr}; return saved.length }`, 40, 2)
    // (compacted at every growth, `stressed`, the rounds leave less)
    for (const level in out) ok(stressed() ? out[level] <= bytes : out[level] === bytes, `O${level}: formatter retains only the aligned string payload (${out[level]} bytes for ${bytes})`)
  }
})

test('allocation: skipped closure branches do not allocate captured cells', () => {
  const source = `let kept = () => -1
    function choose(flag, x) {
      if (flag) { let n = x; const next = () => ++n; kept = next; return next() + next() }
      return x
    }
    export function probe(flag, count) {
      const start = __heap_mark(); let total = 0
      for (let i = 0; i < count; i++) total += choose(flag, i)
      return [__heap_mark() - start, total]
    }
    export function read() { return kept() }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const ex = jz(source, { optimize }).exports
    is(ex.probe(false, 0).join(','), '0,0', 'zero work allocates nothing')
    is(ex.probe(false, 40).join(','), '0,780', 'a skipped branch leaves the heap untouched')
    is(ex.read(), -1, 'a skipped branch does not create its closure')
    for (const count of [1, 1, 4, 0, 1]) {
      is(ex.probe(true, count)[1], count * (count - 1) + count * 3, 'taken calls share each captured counter')
      if (count) is(ex.read(), count + 2, 'the last closure keeps its cell after returning')
      is(ex.probe(false, 40).join(','), '0,780', 'taken → skipped keeps allocation lazy')
    }
  }
})

test('allocation: conditional reference scans do not copy each nested node', () => {
  for (const [node, expected] of [
    [null, null], [[], null], [[';'], null],
    [['=', 'x', 1], 'write'], [['=', 'x', ['+', 'x', 1]], 'read'],
    [['if', 'c', ['=', 'x', 1]], 'read'],
    [['if', 'c', ['=', 'x', 1], ['=', 'x', 2]], 'write'],
    [['if', 'c', ['if', 'd', ['=', 'x', 1], ['=', 'x', 2]], ['=', 'x', 3]], 'write'],
    [['if', 'c', ['if', 'd', ['=', 'x', 1], 'x'], ['=', 'x', 3]], 'read'],
    [['if', 'c', ['=', 'x', 1], ['=', 'y', 2]], 'read'],
    [['for', ['=', 'x', 0], ['<', 'x', 9], ['++', 'x'], 'x'], 'write'],
    [['while', 'c', ['=', 'x', 1]], 'read'],
    [['=>', 'y', ['=', 'x', 1]], 'read'],
  ]) is(firstRefs([';', ['let', 'x'], node]).get('x') ?? null, expected, 'evaluation order and conditional writes keep their verdict')
  is([...firstRefs([';', ['let', 'x', 'y'], ['=', 'y', 'z'], ['if', 'c', ['=', 'z', 'x']]])].join(' '), 'y,write x,read', 'one walk answers for every name declared bare, and for no other')
  let deep = 'x'
  for (let i = 0; i < 16; i++) deep = i % 2 ? ['if', 'c', deep, 'x'] : ['+', 1, deep]
  const source = `const enterNodes = (node, parent, index, enter) => {
      if (enter(node, parent, index) === false) return
      for (let i = 1; i < node.length; i++) { const c = node[i]; if (Array.isArray(c)) enterNodes(c, node, i, enter) }
    }
    const walkAst = (node, { enter }) => { if (Array.isArray(node)) enterNodes(node, null, -1, enter) }
    ${firstRefs.toString()}
    const shallow = [';', ['let', 'x'], ['if', 'c', 'x', 'x']], deep = ${JSON.stringify([';', ['let', 'x'], ['if', 'c', deep, 'x']])}
    export function probe(d, n) {
      const a = d ? deep : shallow, start = __heap_mark()
      let reads = 0
      for (let i = 0; i < n; i++) reads += firstRefs(a).get('x') === 'read' ? 1 : 0
      return reads === n ? __heap_mark() - start : -1
    }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const ex = jz(source, { optimize }).exports
    is(ex.probe(0, 0), 0, 'a zero-work scan allocates nothing')
    const shallow = ex.probe(0, 40)
    is(shallow >= 0, true, 'every scan finds the conditional read')
    for (const depth of [1, 1, 0, 1])
      is(ex.probe(depth, 40), shallow, `O${optimize}: nesting adds no temporary arrays`)
  }
})

test('allocation: free-variable scans do not copy declaration lists', () => {
  const source = `const PARAM_DEFAULT = 2
    ${extractParams.toString()}
    ${classifyParam.toString()}
    const collectParamName = ${collectParamName.toString()}
    ${collectParamNames.toString()}
    const ctx = { func: { locals: new Map(), current: { params: [] } } }
    const repOf = () => null
    ${findFreeVars.toString()}
    const nodes = [[';', 'a', 'b'], ['const', 'a', 'b'],
      ['for', [';', 'a', 'b'], null, null, null], ['for', ['let', 'a', 'b'], null, null, null]]
    const bound = new Set(['a', 'b']), scope = new Set(['a', 'b']), free = []
    export function probe(k, n, explicit) {
      const start = __heap_mark()
      for (let i = 0; i < n; i++) findFreeVars(nodes[k], bound, free, explicit ? scope : null)
      return free.length ? -1 : __heap_mark() - start
    }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const ex = jz(source, { optimize }).exports
    for (const explicit of [0, 1]) {
      is(ex.probe(1, 0, explicit), 0, 'zero scans allocate nothing')
      for (const [decl, control] of [[1, 0], [1, 0], [3, 2], [1, 0]])
        is(ex.probe(decl, 40, explicit), ex.probe(control, 40, explicit),
          `O${optimize}: declarations add no allocation to the same tree walk`)
    }
  }
  const scope = new Set(['outer', 'last']), bound = new Set(), free = []
  findFreeVars(['const', ['=', 'a', 'outer'], ['=', 'b', 'last']], bound, free, scope)
  is(free.join(','), 'outer,last', 'all initializers retain their free references')
  is([...bound].join(','), 'a,b', 'all declarations bind, including the last one')
  is([...scope].join(','), 'outer,last,a,b', 'an explicit scope receives every declaration')
  free.length = 0
  findFreeVars(['for', ['let', ['=', 'i', 'outer'], ['=', 'j', 'last']], null, null, ['+', 'i', 'j']], bound, free, scope)
  is(free.join(','), 'outer,last', 'loop declarations bind before the body is scanned')
  findFreeVars(null, bound, free, scope)
  findFreeVars([], bound, free, scope)
  is(free.join(','), 'outer,last', 'empty input preserves the discovered references')
})

test('allocation: seeded collections apply their capacity floor without adding a reserve', () => {
  const src = `let m = new Map(), s = new Set()
    export function map(n) { const a = []; for (let i = 0; i < n; i++) a.push([i, i + 1]); const h = __heap_mark(); m = new Map(a); return __heap_mark() - h }
    export function set(n) { const a = []; for (let i = 0; i < n; i++) a.push(i); const h = __heap_mark(); s = new Set(a); return __heap_mark() - h }
    export function copy() { const h = __heap_mark(); m = new Map(m); return __heap_mark() - h }
    export function read() { return JSON.stringify([[...m], [...s]]) }`
  for (const level of levels(0, 1, 2, 3)) for (const floor of [2, 8]) for (const compact of [false, true]) {
    const ex = jz(src, { optimize: { level, collectionInitCap: floor }, _compactCollections: compact }).exports
    for (const n of [0, 1, 2, 3, 4, 5, 7, 8, 9, 16, 0, 4, 4]) {
      // the smallest table that holds n (module/collection/ordered.js genOrdCap): half
      // its buckets less one, a quarter less one at the speed tier (the preset's
      // tableLoad), or three in four less one in compact collections
      const load = compact ? 6 : level === 3 ? 2 : 4
      // (the floor is the entries a half-full table holds: twice the buckets at a quarter, ordInitCap)
      const cap = Math.max(load === 2 ? floor * 2 : floor, load === 6 ? (n <= 1 ? 2 : 2 ** Math.ceil(Math.log2(Math.ceil(4 * (n + 1) / 3)))) : 2 ** Math.ceil(Math.log2((8 / load) * (n + 1))))
      // a block's bucket is that share of the entry's stride and its word (layout.js ordStride)
      const stride = (es) => es * load / 8 + 4
      // (the allocator rounds a block to 8 bytes)
      const bytes = (es) => (16 + cap * stride(es) + 7) & ~7, mapBytes = bytes(24)
      is(ex.map(n), mapBytes, `Map(${n}), floor ${floor}, compact ${compact}, O${level}`)
      is(ex.set(n), bytes(16), `Set(${n}), floor ${floor}, compact ${compact}, O${level}`)
      is(ex.copy(), mapBytes, 'a dense copy allocates only its table')
      is(ex.read(), JSON.stringify([Array.from({ length: n }, (_, i) => [i, i + 1]), Array.from({ length: n }, (_, i) => i)]), 'contents and insertion order survive copying and repeated construction')
    }
  }
})

test('allocation: closed destructuring records are reused', () => {
  zero(measure(`const a = [3, 5]
    export function read(a) { const [x, y] = a; return x + y }
    const run = i => { a[0] = i; return read(a) }`), 'array destructuring after warmup')
  zero(measure(`const a = [[3, 5], [7, 11]]
    export function read(a) { const [[x, y], [z, w]] = a; return x + y + z + w }
    const run = i => { a[0][0] = i; return read(a) }`), 'nested destructuring after warmup')
})

test('allocation: a dynamic method call passes its arguments inline', () => {
  // `pick` returns one of two shapes: the receiver's slot is read at runtime and the closure called through the dynamic path.
  // (both records are the module's: a literal `pick` ran would be a new record each call)
  zero(measure(`const o = { add: (a, b) => a + b, id: (x) => x, n: 1 }
const p = { add: (a, b) => a * b, id: (x) => x }
const pick = (k) => k ? o : p
const run = (i) => pick(i & 1).add(i, 2) + pick(1 - (i & 1)).id(i)`), 'a dynamic method call')
})

test('allocation: a cache hit returns before the view it would build', () => {
  zero(measure(`const views = new Map()
const facts = new Map()
facts.set('k', 3)
const view = (scope) => {
  let cached = views.get(scope)
  if (cached) return cached
  const keys = new Map()
  const keyOf = (name) => { let k = keys.get(name); if (k !== undefined) return k; k = name + scope; keys.set(name, k); return k }
  const kindOf = (n) => typeof n === 'string' ? facts.get(keyOf(n)) ?? 0 : n[0] === '.' ? kindOf(n[1]) + 1 : 0
  const rec = (n) => n > 0 ? rec(n - 1) + 1 : 0
  cached = { kindOf, keyOf, rec, sidOf: (name) => kindOf(name) & 7, valOf: (name) => kindOf(name) * 2 }
  views.set(scope, cached)
  return cached
}
const q = { at: (x) => view(x), other: 1 }
const run = (i) => q.at('f').kindOf('k') + view(1).sidOf('k') + view(2).rec(3)`), 'a cached view')
})

test('allocation: a closure boxes only the captures it mutates', () => {
  // `scope` (a parameter) and `base` (a capture) are copied into the nested
  // closures; `count`, mutated after its capture, is the one cell, made
  // when `bump` is declared, so a call that returns early makes none.
  zero(measure(`const mk = (base) => (scope) => {
  if (scope < 0) return base
  let count = 0
  const bump = () => ++count
  const read = () => base + scope + count
  bump()
  return read()
}
const f = mk(10)
const run = (i) => f(-1)`), 'an early return')
  const out = measure(`const mk = (base) => (scope) => {
  if (scope < 0) return base
  let count = 0
  const bump = () => ++count
  const read = () => base + scope + count
  bump()
  return read()
}
const f = mk(10)
const run = (i) => f(i)`)
  // one cell for \`count\`, two closure environments (bump: count; read: base, scope, count),
  // each under the 16-byte header the compaction and reach walks read its count from
  for (const level in out) is(out[level] <= 8 + (16 + 8) + (16 + 24), true, `the mutated capture's cell and the closures alone (${out[level]} bytes at O${level})`)
})

test('allocation: a push loop grows its array in place at the heap top', () => {
  // The array's storage ends at the heap top, so each doubling extends it
  // instead of copying: the arena holds one capacity (at most twice the
  // length), not every doubling's.
  const out = measure(`const run = (i) => { const r = []; for (let k = 0; k < 100; k++) r.push(k); return r.length }`, 200)
  for (const level in out) is(out[level] <= 16 + 2 * 100 * 8, true, `one capacity for 100 pushes (${out[level]} bytes at O${level})`)
})

test('allocation: a rest parameter that never escapes reads the argument slots', () => {
  // watr's ByteBuf: method closures over their object, `push(...xs)` and a
  // `for…of` reached through an unknown receiver (the slot view); a module
  // function's `for…of` called with fixed arities (the per-arity clone).
  zero(measure(`const mk = (cap) => {
  const b = { buf: new Uint8Array(cap), length: 0 }
  b.push = (...xs) => { for (let i = 0; i < xs.length; i++) b.buf[b.length++] = xs[i]; return b.length }
  b.add = (k, ...xs) => { let s = k; for (const x of xs) s += x; return s }
  b.reset = () => { b.length = 0 }
  return b
}
const bb = mk(64)
const total = (...xs) => { let s = 0; for (const x of xs) s += x; return s }
const write = (out, i) => { out.push(i & 0xff); out.push(1, 2, 3, 4); const s = out.add(1, i) + out.add(1, 2, 3); out.reset(); return s }
const run = (i) => write(bb, i) + total(i) + total(1, 2, 3) + bb.length`), 'a rest parameter')
})

test('allocation: a queue reuses the head its shifts vacate', () => {
  // A shift moves the header up one slot; a push that finds the tail full
  // slides the elements back down to the storage's base (module/array.js
  // __arr_grow) instead of extending the storage by one slot per pair. Warmed
  // past the one doubling that settles the capacity at twice the length.
  zero(measure(`const a = []; for (let k = 0; k < 1000; k++) a.push(k)
const run = (i) => { const v = a.shift(); a.push(v); return v }`, 3000, 1200), 'a shift then a push')
})

test('allocation: private string builders grow linearly', () => {
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { bytes, build } = jz(`
      export function bytes(n) {
        const h = __heap_mark(); let s = '';
        for (let i = 0; i < n; i++) s += 'ab';
        return __heap_mark() - h + (s.length === n * 2 ? 0 : 1000000)
      }
      export function build(n) { let s = ''; for (let i = 0; i < n; i++) s += 'ab'; return s }
    `, { optimize }).exports
    is(bytes(0), 0, `empty builder O${optimize}`)
    for (const n of [100, 100, 1000]) {
      ok(bytes(n) <= n * 4 + 32, `O${optimize}, ${n} appends stay within output bytes plus one header`)
      is(build(n), 'ab'.repeat(n), `terminal return O${optimize}, n=${n}`)
    }
  }
})

test('allocation: copied concat results do not retain builder storage', () => {
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { run } = jz(`export function run(n) {
      const h = __heap_mark(); let s = '';
      for (let i = 0; i < n; i++) s += 'abcdefgh';
      const copy = s + '!';
      for (let i = 0; i < 8; i++) s += 'z';
      return [__heap_mark() - h, s.length, copy.length, copy.charCodeAt(copy.length - 1)]
    }`, { optimize }).exports
    for (const n of [0, 100, 100, 1000]) {
      const [bytes, len, copied, end] = run(n)
      // Every tier preserves text and allocates in proportion to it: the build (16 bytes an
      // append), the copy (as much), and the buffer of twice the size the build moves to once the
      // copy lies above it (module/string.js `__sb_room`), with the placement of blocks of a page
      // and more (a quarter page apart).
      ok(bytes < n * 64 + 8192, `O${optimize}: copies and appends use linear storage`)
      is([len, copied, end], [n * 8 + 8, n * 8 + 1, 33], `O${optimize}: the copied result stays unchanged`)
    }
  }
})

// A bump allocator packs arrays back to back, so two of 2^k bytes start one
// header (16 bytes) apart in their low twelve address bits: a kernel storing
// to one and loading the other an element later matches an in-flight store
// there on every iteration (4K aliasing).
test('allocation: blocks of 4 KiB or more start a quarter page apart mod 4096', () => {
  const src = `export let ends = (n) => {
    const a = new Float64Array(n), e0 = __heap_mark()
    const b = new Float64Array(n), e1 = __heap_mark()
    const c = new Float64Array(n), e2 = __heap_mark()
    const d = new Float64Array(n), e3 = __heap_mark()
    a[1] = 1; b[1] = 2; c[1] = 3; d[1] = 4
    return [e0 % 4096, e1 % 4096, e2 % 4096, e3 % 4096, a[1] + b[1] + c[1] + d[1]]
  }`
  const steps = r => [1, 2, 3].map(k => (r[k] - r[k - 1] + 4096) % 4096)
  for (const optimize of levels(2, 3, 'size')) {
    const r = jz(src, { optimize }).exports.ends(1024)
    is(r[4], 10, `O${optimize}: the arrays hold their values`)
    is(steps(r), optimize === 'size' ? [16, 16, 16] : [1024, 1024, 1024], `O${optimize}: 8 KiB arrays, ends mod 4096`)
    // below the threshold arrays stay packed
    is(steps(jz(src, { optimize }).exports.ends(64)), [528, 528, 528], `O${optimize}: 512-byte arrays stay packed`)
  }
  // the host places the arrays it hands a kernel the same way
  const { memory } = jz('export let f = (a) => a[0]', { optimize: 2 })
  const offs = [0, 1, 2, 3].map(() => offset(memory.Float64Array(new Float64Array(1024))) % 4096)
  is([1, 2, 3].map(k => (offs[k] - offs[k - 1] + 4096) % 4096), [1024, 1024, 1024], 'host-allocated 8 KiB arrays')
})

// The memory-growth helper runs only past the memory's end (module/core.js
// `__memgrow`): a 4 GiB memory, the wasm32 maximum, whose end wrapped an i32
// to 0, sent every allocation through it, and an in-place string extension
// called it on every append whatever the room.
test('allocation: the growth helper runs only where an allocation passes the memory end', async () => {
  const src = `export let f = (n) => { let s = '', kept = []
    for (let i = 0; i < n; i++) { kept.push([i, i + 1]); s += 'ab' }
    return kept.length + s.length + kept[n - 1][1] }
  export let g = (n) => { let s = 'start:'; for (let i = 0; i < n; i++) s += 'abcdefgh'; return s.length }`
  for (const memory of [undefined, 65536]) {
    const { instance } = await WebAssembly.instantiate(compile(src, { optimize: 'speed', helperCounters: true, ...(memory ? { memory } : {}) }))
    const e = instance.exports
    e.__helper_counts_reset?.()
    const before = e.memory.buffer.byteLength
    is(e.f(2000), 2000 + 4000 + 2000, `result, memory ${memory ?? 'default'}`)
    is(e.g(2000), 6 + 16000, `appends, memory ${memory ?? 'default'}`)
    // about one call per growth, which doubles the memory below 128 MiB: the JS
    // host's memory starts at 17 pages, WASI's at one, ten doublings short of this
    const grows = Number(e.__hc_memgrow?.value ?? 0), doublings = Math.ceil(Math.log2(e.memory.buffer.byteLength / before))
    ok(grows <= doublings + 1, `memory ${memory ?? 'default'}: ${grows} growth calls for 4000 allocations and 4000 appends, the memory doubling ${doublings} times`)
  }
})
