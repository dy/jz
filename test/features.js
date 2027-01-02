// Spread, destruct alias, TypedArrays, Set, Map
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { adaptI64, levels, belowOpt, onKernel, onWasi, ownedLevels } from './_matrix.js'
import { run, oracle, jz, compile, agreeScript } from './util.js'
import { UNDEF_NAN } from '../interop.js'
import { TABLE, ordBytes } from '../layout.js'

test('optional chains: grouping preserves chain boundaries, receivers and argument order', () => {
  const source = `let gets = 0, args = 0, keys = 0
    function pick(n) { gets++; return n === 0 ? null : n === 1 ? {child: null} : {child: {value: n, method(x) { return this.value + x }}} }
    function key() { keys++; return 'method' }
    export function read(n) {
      gets = 0
      try { return ['ok', (pick(n)?.child).value, gets] }
      catch (e) { return ['throw', e.name, gets] }
    }
    export function call(n) {
      gets = args = keys = 0
      try { const value = (pick(n)?.child[key()])(++args); return ['ok', value, gets, args, keys] }
      catch (e) { return ['throw', e.name, gets, args, keys] }
    }
    export function continuous(n) {
      gets = args = keys = 0
      try { const value = pick(n)?.child[key()](++args); return ['ok', value, gets, args, keys] }
      catch (e) { return ['throw', e.name, gets, args, keys] }
    }`
  const ref = oracle(source)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const m = jz(source, { optimize }).exports
    for (const name of ['read', 'call', 'continuous']) for (const n of [0, 1, 2, 7])
      is(m[name](n), ref[name](n), `${name}(${n}) at O${optimize}`)
  }
})


// Object destruct alias

test('destruct: {x: a, y: b} = obj', () => {
  is(run(`export let f = () => {
    let o = {x: 10, y: 20}
    let {x: a, y: b} = o
    return a + b
  }`).f(), 30)
})

// Array spread

test('spread: [...a, ...b] values', () => {
  const { f } = run(`export let f = () => {
    let a = [10, 20]
    let b = [30, 40]
    let c = [...a, ...b]
    return c[0] + c[1] + c[2] + c[3]
  }`)
  is(f(), 100)
})

test('spread: [...a, 99]', () => {
  const { f } = run(`export let f = () => {
    let a = [1, 2, 3]
    let b = [...a, 99]
    return b[3]
  }`)
  is(f(), 99)
})

test('in: array numeric index exists', () => {
  const { f } = jz(`export let f = () => {
    let list = [7]
    return 0 in list
  }`).exports
  is(f(), true)
})

test('in: array alias table resolves numeric membership', () => {
  const { f } = run(`export let f = () => {
    let list = [7]
    list['$>'] = 0
    let n = list['$>']
    return n in list ? n : -1
  }`)
  is(f(), 0)
})

test('spread: preserves left-to-right evaluation order', () => {
  const { f } = jz(`export let f = () => {
    let idx = "$>"
    let side = () => { idx = 0/0; return [] }
    let code = [[idx, [], []], ...side()]
    return code[0][0] === "$>"
  }`).exports
  is(f(), true)
})

test('for-in: compile-time unroll clones body per key', () => {
  const { f } = run(`export let f = () => {
    let section = {tag: 13, code: 10}
    let ctx = []
    for (let kind in section) {
      ;(ctx[section[kind]] = ctx[kind] = []).name = kind
    }
    return (ctx.tag !== ctx.code) + (ctx.tag.name == "tag") + (ctx.code.name == "code")
  }`)
  is(f(), 3)
})

test('array methods: chained receiver evaluates once', () => {
  const { f } = run(`export let f = () => {
    let arr = [['func']]
    let a = 0, b = 0
    arr.filter((n) => {
      let kind = n[0]
      if (kind == 'func') a += 1
      if (kind == 'tag') a += 2
      return true
    }).forEach((n) => {
      let kind = n[0]
      if (kind == 'func') b += 1
      if (kind == 'tag') b += 2
    })
    return a * 10 + b
  }`)
  is(f(), 11)
})

test('callbacks: captured arrays keep dynamic properties', () => {
  const { f } = run(`export let f = () => {
    let section = {func: 3, code: 10, tag: 13}
    let ctx = []
    let seq = [['func']]
    let seen = 0
    for (let kind in section) (ctx[section[kind]] = ctx[kind] = []).name = kind
    seq.forEach((n) => {
      if (n[0] == 'func') seen += (ctx.code === ctx[10]) * 10 + (ctx.tag === ctx[13])
    })
    return seen
  }`)
  is(f(), 11)
})

test('callbacks: captured arrays support computed dynamic keys', () => {
  const { f } = run(`export let f = () => {
    let section = {func: 3, code: 10, tag: 13}
    let ctx = []
    let seq = [['func']]
    let seen = 0
    for (let kind in section) (ctx[section[kind]] = ctx[kind] = []).name = kind
    seq.forEach((n) => {
      let kind = n[0]
      let items = ctx[kind]
      items.push(1)
      seen += (ctx[3].length == 1) * 100 + (ctx.func.length == 1) * 10 + (items.length == 1)
    })
    return seen
  }`)
  is(f(), 111)
})

// TypedArrays

test('Float64Array: create + length', () => {
  const { f } = run(`export let f = () => {
    let a = new Float64Array(10)
    return a
  }`)
  ok(isNaN(f()))  // NaN-boxed pointer
})

test('Int32Array: create', () => {
  const { f } = run(`export let f = () => {
    let a = new Int32Array(5)
    return a
  }`)
  ok(isNaN(f()))
})

// Set

test('Set: create + add + has', () => {
  const { f } = run(`export let f = () => {
    let s = new Set()
    s = s.add(42)
    return s.has(42)
  }`)
  is(f(), true)
})

test('Set: has missing', () => {
  const { f } = run(`export let f = () => {
    let s = new Set()
    s = s.add(1)
    return s.has(99)
  }`)
  is(f(), false)
})

test('Set: size', () => {
  const { f } = run(`export let f = () => {
    let s = new Set()
    s = s.add(1)
    s = s.add(2)
    s = s.add(3)
    return s.size
  }`)
  is(f(), 3)
})

test('Set: no duplicates', () => {
  const { f } = run(`export let f = () => {
    let s = new Set()
    s = s.add(1)
    s = s.add(1)
    s = s.add(1)
    return s.size
  }`)
  is(f(), 1)
})

test('Set: delete returns 1 if found', () => {
  const { f } = run(`export let f = () => {
    let s = new Set()
    s = s.add(10)
    return s.delete(10) + s.has(10)
  }`)
  is(f(), 1)  // delete=1, has=0
})

// Map

test('Map: set + get', () => {
  const { f } = run(`export let f = () => {
    let m = new Map()
    m = m.set(1, 100)
    m = m.set(2, 200)
    return m.get(1) + m.get(2)
  }`)
  is(f(), 300)
})

test('Map: literal numeric get uses prehashed lookup', () => {
  // Inspect jz's pre-watr structure: jz emits `__map_get_h` when the key is a
  // literal it can prehash. watr's `inlineOnce` then folds the call body into
  // the caller — disable watr to assert the dispatch decision survives.
  const wat = compile(`export let f = () => {
    let m = new Map()
    m = m.set(1, 100)
    return m.get(1)
  }`, { wat: true, optimize: { watr: false } })
  ok(/\((return_call|call) \$__map_get_h\b/.test(wat))
  ok(!/\(call \$__map_get\s/.test(wat))
})

test('collection: string probes capture receiver and key before ignored argument effects', () => {
  const src = `export function f(n,kind) {
    const m=new Map(),s=new Set();let trace='',key=n?'héllo🙂':'',other='other'
    m.set(key,7);s.add(key)
    function recv(){trace+='r';return m}
    function read(){trace+='k';return key}
    function later(){trace+='i';m.set(key,9);key=other;return 0}
    const value=recv().get(read(),later())
    const hit=m.has(n?'héllo🙂':'',trace+='h'),setHit=s.has(n?'héllo🙂':'',trace+='s')
    const coll=kind?m:s,dynamic=coll.has(n?'héllo🙂':'')
    let error;try{m.get(read(),fail())}catch(e){error=e.name}
    function fail(){trace+='e';throw new Error('stop')}
    return [value,hit,setHit,dynamic,error,trace,key]
  }`
  const js=oracle(src).f
  for(const optimize of levels(0,1,2,3,'size')) {
    const f=run(src,{optimize}).f
    for(const [n,k] of [[0,0],[0,0],[1,1],[1,0],[0,1],[0,0]])
      is(f(n,k),js(n,k),`O${optimize}, key ${n}, receiver ${k}`)
  }
})

test('collection: nullable string keys keep generic hashing across growth and deletion', () => {
  const src = `export function f(n) {
    const m=new Map(),s=new Set(),keys=['short','long unicode 🙂 key']
    m.set(undefined,71);s.add(undefined)
    for(let i=0;i<100;i++){const key='key'+i;m.set(key,i);s.add(key)}
    m.set(keys[0],7);m.set(keys[1],9);s.add(keys[0]);s.add(keys[1])
    const key=keys[n],before=[m.get(key),m.has(key),s.has(key)]
    m.delete(key);s.delete(key)
    return [before,m.get(key),m.has(key),s.has(key)]
  }`
  const js=oracle(src).f
  for(const optimize of levels(0,1,2,3,'size')) {
    const f=run(src,{optimize}).f
    for(const n of [0,0,1,2,100,1,0])is(f(n),js(n),`O${optimize}, index ${n}`)
  }
})

// A key proven a Number hashes inline, by $__map_hash's own number arms: the
// probe finds what the store hashed, NaN, both zeros and fractions included.
test('collection: number keys probe by the hash their store took', () => {
  const src = `export function f(k, kind) {
    const m=new Map(),s=new Set(),zero=k*0,keys=[k,k+0.5,-zero,zero,0/zero,1/zero,-1/zero,k*1e300,2**53+k,-k-3]
    for(let i=0;i<keys.length;i++){m.set(keys[i],i);s.add(keys[i])}
    for(let i=0;i<64;i++){m.set(i*3+k,i);s.add(i*3+k)}
    const coll=kind?m:s
    let out=''
    for(let i=0;i<keys.length;i++){const x=keys[i]*1;out+=m.get(x)+','+m.has(x)+','+s.has(x)+','+coll.has(x)+';'}
    for(let i=0;i<200;i++){const x=i*0.5+k;out+=(s.has(x)?1:0)+(m.has(x)?2:0)}
    return out
  }`
  const js=oracle(src).f
  for(const optimize of levels(0,1,2,3,'size')) {
    const f=run(src,{optimize}).f
    for(const [k,kind] of [[0,0],[1,1],[2.5,0],[-4,1],[0,1]]) is(f(k,kind),js(k,kind),`O${optimize}, k ${k}, receiver ${kind}`)
  }
  if (belowOpt(2)) return
  const wat = compile(`export let f = (n) => { const s = new Set(); for (let i = 0; i < n; i += 3) s.add(i); let c = 0; for (let i = 0; i < n; i++) if (s.has(i)) c++; return c }`, { wat: true, optimize: { level: 2, watr: false } })
  ok(/call \$__set_has_ob\b/.test(wat) && !/call \$__set_has\s/.test(wat), 'a counter probes by the bits form')
})

// A statement that asks a Map or a Set about a key and stores it finds the key
// once (compile/emit/fuse-probes.js); the find takes the key's form as the
// methods' probes do (collection/forms.js keyForm): a number's bits, a
// reference's or an atom's bits alone (`_or`: no NaN or zero to fold), a
// string's content, the table's offset. Keys of every kind meet in one table.
test('collection: a statement\'s find takes its key\'s form', () => {
  const src = `export function f(n, k) {
    const objs = [], strs = [], nums = [0, -0, NaN, 1.5, -1, 2 ** 40, k, k + 0.5]
    for (let i = 0; i < 12; i++) { objs.push({ id: i }); strs.push('s' + (i % 7) + (i > 9 ? 'x' : '')) }
    const atoms = [undefined, null, true, false]
    const mo = new Map(), ms = new Map(), mn = new Map(), so = new Set(), mix = new Map()
    let out = 0
    for (let r = 0; r < n; r++) for (let i = 0; i < 12; i++) {
      const o = objs[(i * 5 + r) % 12], s = strs[(i * 3 + r) % 12], x = nums[(i + r) % 8], a = atoms[(i + r) % 4]
      if (!mo.has(o) || mo.get(o) < i) mo.set(o, i)
      let c = ms.get(s)
      if (c === undefined) { c = i; ms.set(s, c) }
      mn.set(x, (mn.get(x) || 0) + 1)
      if (!so.has(o)) { so.add(o); out += o.id }
      if (!mix.has(a)) mix.set(a, i)
      const key = i % 4 === 0 ? o : i % 4 === 1 ? s : i % 4 === 2 ? x : a
      if (!mix.has(key)) mix.set(key, r)
      if (i % 5 === r % 5) { mo.delete(objs[i]); mn.delete(nums[i % 8]); so.delete(objs[(i + 1) % 12]) }
    }
    const fold = (m) => { let h = m.size; for (const [key, v] of m) h = (h * 31 + (typeof key === 'object' && key ? key.id : typeof key === 'string' ? key.length : typeof key === 'number' ? (key === key ? key * 3 : 7) : String(key).length) + v) % 1000003; return h }
    return [fold(mo), fold(ms), fold(mn), so.size, fold(mix), out]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const f = run(src, { optimize }).f
    for (const [n, k] of [[1, 0], [3, 2], [9, -0], [20, 3.5]]) is(f(n, k), js(n, k), `O${optimize}, n ${n}, k ${k}`)
  }
  if (belowOpt(2)) return
  const wat = compile(src, { wat: true, optimize: { level: 2, watr: false } })
  ok(/call \$__map_find_or\b/.test(wat) && /call \$__map_find_os\b/.test(wat) && /call \$__set_find_or\b/.test(wat), 'an object\'s, a string\'s and a Set\'s object\'s find by their forms')
  // (the value the arm stores in a name of its own: what an older name's new value is made, prepare/split-lives.js)
  for (const put of ['c = i; ms.set(s, c); out += c', 'const d = i * 2; ms.set(s, d); out += d']) {
    const kept = compile(`export let f = (n) => { const ms = new Map(), strs = ['a', 'bc', 'def']; let out = 0; for (let i = 0; i < n; i++) { const s = strs[i % 3]; let c = ms.get(s); if (c === undefined) { ${put} } } return out }`, { wat: true, optimize: { level: 2, watr: false } })
    ok(/call \$__map_find_os\b/.test(kept) && !/call \$__map_get/.test(kept), put)
  }
  const ints = compile(`export let f = (n) => { const m = new Map(); let c = 0; for (let i = 0; i < n; i++) { const k = i * 7 % 13; if (!m.has(k)) { m.set(k, i); c++ } } return c + m.size }`, { wat: true, optimize: { level: 2, watr: false } })
  ok(/call \$__map_find_ob\b/.test(ints) && !/call \$__map_find\b/.test(ints), 'a number\'s find by the bits form')
  ok(/call \$__map_put_at_ob\b/.test(ints) && !/call \$__map_put_at\b/.test(ints) && !/call \$__map_set\b/.test(ints), 'its insertion by the same form, a full table\'s by the bits form\'s upsert')
})

// The speed tier lays a Set's and a Map's table a quarter full (collection/ordered.js
// load): its index holds four buckets an entry, so a find walks a shorter run; a new
// table starts with the entries a half-full one of eight buckets holds. Its buckets are
// filled with zeros as it is made (`__ord_new`): a block a call frees holds the bytes of
// the last, which read as buckets in use.
test('collection: the speed tier\'s tables are a quarter full', () => {
  const src = `export let f = (n) => { const m = new Map(), s = new Set(); for (let i = 0; i < n; i++) { m.set(i * 3, i); s.add(i * 5) } let c = 0; for (let i = 0; i < n; i++) c += (m.get(i) ?? 0) + (s.has(i) ? 1 : 0); return c + m.size + s.size }`
  const js = oracle(src).f
  // (the speed tier on every leg: its tables are the ones laid out so)
  for (const optimize of ['speed', ...levels(2, 'size')]) {
    const f = run(src, { optimize }).f
    for (const n of [0, 1, 3, 4, 40, 1000, 7, 3]) is(f(n), js(n), `O${optimize}, n ${n}`)
  }
  if (onKernel() || onWasi()) return
  // (what a new table takes: its header and the block of its buckets and entries, layout.js ordBytes)
  for (const [optimize, cap, load] of [['speed', 16, 2], [2, 8, 4]]) {
    const { instance } = jz('export let map = () => new Map(), set = () => new Set()', { optimize }), heap = () => instance.exports.__jz_heap.value
    for (const [kind, entry] of [['map', 24], ['set', 16]]) {
      const at = heap(); instance.exports[kind]()
      is(heap() - at, 16 + TABLE.BYTES + ordBytes(cap, entry, load), `a new ${kind} at ${optimize}: ${cap} buckets, ${load} in eight filled`)
    }
  }
})

test('Map: get missing returns nullish', () => {
  const r = jz(`export let f = () => {
    let m = new Map()
    m = m.set(1, 100)
    return m.get(99)
  }`)
  const { f } = adaptI64(r.module, r.instance.exports)
  is(f(), UNDEF_NAN)
})

test('Map: overwrite', () => {
  const { f } = run(`export let f = () => {
    let m = new Map()
    m = m.set(1, 100)
    m = m.set(1, 999)
    return m.get(1)
  }`)
  is(f(), 999)
})

test('Map: SameValueZero keys', () => {
  const { f } = run(`export let f = () => {
    let m = new Map()
    m = m.set('x', 7)
    m = m.set(NaN, 3)
    m = m.set(-0, 2)
    return m.has('x') && m.get('x') === 7 && m.has(NaN) && m.get(NaN) === 3 && m.has(0) && m.get(0) === 2
  }`)
  is(f(), true)
})

test('Map: delete uses Map lookup semantics', () => {
  const { f } = run(`export let f = () => {
    let m = new Map()
    m = m.set('x', 7)
    return m.delete('x') + m.has('x')
  }`)
  is(f(), 1)
})

test('Map: size', () => {
  const { f } = run(`export let f = () => {
    let m = new Map()
    m = m.set(1, 10)
    m = m.set(2, 20)
    m = m.set(3, 30)
    return m.size
  }`)
  is(f(), 3)
})

// instanceof

function runJzify(code) {
  return jz(code, { jzify: true }).exports
}

test('instanceof jzify: Array → Array.isArray', () => {
  const { f } = runJzify(`export let f = () => {
    let x = [1, 2, 3]
    return x instanceof Array
  }`)
  is(f(), true)
})

test('instanceof jzify: Array.isArray rejects non-array', () => {
  const { f } = runJzify(`export let f = (x) => x instanceof Array`)
  is(f(42), false)
  is(f('hello'), false)
})

test('instanceof jzify: Object → typeof === object', () => {
  const { f } = jz(`export let f = () => {
    let x = {}
    return x instanceof Object
  }`, { jzify: true }).exports
  is(f(), true)
})

test('instanceof jzify: Object rejects primitives', () => {
  const { f } = runJzify(`export let f = () => {
    return (1 instanceof Object) + ('hi' instanceof Object)
  }`)
  is(f(), 0)
})

test('instanceof jzify: Float64Array → typeof === object', () => {
  const { f } = runJzify(`export let f = () => {
    let x = new Float64Array(1)
    return x instanceof Float64Array
  }`)
  is(f(), true) // __is_typed is VAL.BOOL — the boundary marshals a real boolean, like host instanceof
})

test('instanceof: runtime native kinds reject Numbers with matching tag bits', () => {
  const ctors = ['Array', 'Map', 'Set', 'ArrayBuffer', 'Int8Array', 'Uint8Array',
    'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
    'Float32Array', 'Float64Array', 'DataView', 'Object', 'Error', 'TypeError']
  const constructions = ['[]', 'new Map()', 'new Set()', 'new ArrayBuffer(0)',
    ...ctors.slice(4, 13).map(c => `new ${c}(0)`), 'new DataView(new ArrayBuffer(0))',
    '{}', 'new Error("x")', 'new TypeError("x")',
    'new Int32Array(new ArrayBuffer(16),4,2)', 'new Float64Array(3).subarray(1)',
    'new DataView(new ArrayBuffer(16),4,8)', 'null', 'undefined', 'true', '"x"', '7n']
  const src = `export function classify(x){return [${ctors.map(c => `x instanceof ${c}`).join(',')},
      Array.isArray(x),ArrayBuffer.isView(x)]}
    export function local(i){const values=[${constructions.join(',')}];return classify(values[i])}
    export function bits(hi){const raw=new Uint32Array([305419896,hi]);
      return classify(new Float64Array(raw.buffer)[0])}`
  const ref = oracle(src)
  const numbers = [0, -0, .5, -.5, ...Array.from({length:33}, (_,i) => i-16),
    2**31, 2**32, Number.MAX_VALUE, Number.MIN_VALUE, Infinity, -Infinity, NaN, -NaN]
  for (const level of levels(0, 1, 2, 3, 'size')) {
    const got = run(src, { optimize: {level, sourceInline: false} })
    for (const n of numbers) is(got.classify(n), ref.classify(n), `Number ${n} O${level}`)
    for (const n of [undefined,null,false,true,'', 'x'])
      is(got.classify(n), ref.classify(n), `primitive ${String(n)} O${level}`)
    for (let i=0; i<constructions.length; i++)
      is(got.local(i), ref.local(i), `${constructions[i]} O${level}`)
    // Negative quiet NaNs remain Numbers regardless of the payload's tag bits.
    for (let tag=0; tag<16; tag++) {
      const hi=(0xfff80000 | (tag<<15)) >>> 0
      is(got.bits(hi), ref.bits(hi), `negative NaN tag ${tag} O${level}`)
    }
    for(const hi of [0xfff98007,0xfff98040,0xfff98047])
      is(got.bits(hi),ref.bits(hi),`negative typed/view aux ${hi} O${level}`)
  }
})

test('instanceof: native kind predicates evaluate operands once and preserve throws', () => {
  const src = `let calls=0
    function value(mode){calls++;if(mode===2)throw 'boom';return mode?new Float64Array(0):7}
    export function f(mode){calls=0;try{return [value(mode) instanceof Set,
      value(mode) instanceof Float64Array,value(mode) instanceof Object,
      Array.isArray(value(mode)),ArrayBuffer.isView(value(mode)),calls]}
      catch(e){return [e,calls]}}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const got=run(src,{optimize})
    for(const mode of [0,0,1,2,1,0]) is(got.f(mode),ref.f(mode), `once/throw/reuse ${mode} O${optimize}`)
  }
})

test('instanceof: unknown constructor rejects instead of guessing from the receiver', () => {
  // without a JS host it is a compile-time rejection; under one, the host's
  // global, whose read throws where the host has none (test/host-globals.js)
  throws(() => jz(`export let f = (x) => x instanceof MyClass`, { host: 'wasi' }), /instanceof/)
  throws(() => jz(`export let f = () => ({}) instanceof MyClass`, { host: 'wasi' }), /instanceof/)
  if (!onWasi()) throws(() => jz(`export let f = () => ({}) instanceof MyClass`).exports.f(), /MyClass is not defined/)
})

test('instanceof Object: aliases, nullish values and single evaluation', () => {
  const src = `export let f = () => {
    var O = Object
    var O = Object
    let calls = 0
    function value() { calls++; return {} }
    return [({}) instanceof O, value() instanceof O, calls,
      null instanceof O, undefined instanceof O, NaN instanceof O,
      1 instanceof O, 'x' instanceof O, true instanceof O,
      (() => 1) instanceof O, [] instanceof O]
  }`
  for (const optimize of levels()) {
    is(run(src, { optimize }).f(), oracle(src).f())
    throws(() => jz(`export let f = (Object) => ({}) instanceof Object`, { optimize }), /instanceof/)
    throws(() => jz(`export let f = () => { const O = Object; O = Object; return ({}) instanceof O }`, { optimize }), /constant/)
    throws(() => jz(`export let f = () => { let O = Object; O = Array; return ({}) instanceof O }`, { optimize }), /reassign/)
  }
})

test('instanceof jzify: nested expression', () => {
  const { f } = runJzify(`export let f = () => {
    let a = [1, 2]
    return (a instanceof Array) + (a instanceof Object)
  }`)
  is(f(), 2)
})

// jzify normalizations (test262)
// jzify rewrites pre-let JS into the lex-only subset jz accepts.

test('jzify: var initializer compiles as assignment to the declared name', () => {
  const exports = runJzify(`export let _run = () => { var x = 1; return x }`)
  is(exports._run(), 1)
})

test('jzify: for (var k in obj) compiles', () => {
  const exports = runJzify(`export let _run = () => {
    let o = { a: 1, b: 2 }
    let n = 0
    for (var k in o) n += 1
    return n
  }`)
  is(exports._run(), 2)
})

test('jzify: for (const x of xs || []) normalizes fallback source', () => {
  const exports = runJzify(`export let _run = () => {
    let xs = [1, 2]
    let n = 0
    for (const x of xs || []) n += x
    return n
  }`)
  is(exports._run(), 3)
})

test('jzify: preserves new Array(n) length constructor', () => {
  const exports = runJzify(`export let _run = () => {
    let a = new Array(4)
    return a.length
  }`)
  is(exports._run(), 4)

  const wasm = compile(`export let _run = () => {
    let a = new Array(4).fill(2)
    return a.length + a[0]
  }`, { jzify: true })
  ok(wasm.byteLength > 0)
})

test('jzify: supports bare Array(n) length constructor', () => {
  const exports = runJzify(`export let make = (n) => {
    let a = Array(n)
    return a.length
  }`)
  is(exports.make(4), 4)
})

test('jzify: lowers bare multi-arg Array call to array literal', () => {
  const exports = runJzify(`export let _run = () => {
    let a = Array(4, 5, 6)
    return a.length + a[0] + a[1] + a[2]
  }`)
  is(exports._run(), 18)
})

test('jzify: lowers multi-arg new Array call to array literal', () => {
  const exports = runJzify(`export let _run = () => {
    let a = new Array(7, 8)
    return a.length + a[0] + a[1]
  }`)
  is(exports._run(), 17)
})

test('jzify: preserves property access on new Array result', () => {
  const exports = runJzify(`export let _run = () =>
    new Array(7, 8).length
  `)
  is(exports._run(), 2)
})

test('jzify: lowers destructured arrow params with expression object body', () => {
  const exports = runJzify(`export let _run = () =>
    [[1, 2]].map(([a, b]) => ({ sum: a + b }))[0].sum
  `)
  is(exports._run(), 3)
})

test('jzify: folds static esbuild __export helper to live local binding', () => {
  // esbuild emits `__export(src_exports, { default: () => mod_default })`.
  // The fold rewrites `src_exports.default()` to `mod_default()` at build time.
  const { _run } = jz(`
    var __defProp = Object.defineProperty;
    var __export = (target, all) => {
      for (var name in all)
        __defProp(target, name, { get: all[name], enumerable: true });
    };
    var src_exports = {};
    __export(src_exports, { default: () => mod_default });
    function impl() { return 42 }
    var mod_default = impl;
    export let _run = () => src_exports?.default();
  `, { jzify: true }).exports
  is(_run(), 42)
})

test('jzify: folds esbuild CommonJS interop Object helper aliases', () => {
  const { _run } = runJzify(`
    var __create = Object.create;
    var __defProp = Object.defineProperty;
    var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
    var __getOwnPropNames = Object.getOwnPropertyNames;
    var __getProtoOf = Object.getPrototypeOf;
    var __hasOwnProp = Object.prototype.hasOwnProperty;
    var __commonJS = (cb, mod) => function __require() {
      return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
    };
    var __copyProps = (to, from, except, desc) => {
      if (from && typeof from === "object" || typeof from === "function") {
        for (let key of __getOwnPropNames(from))
          if (!__hasOwnProp.call(to, key) && key !== except)
            __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
      }
      return to;
    };
    var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
      isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
      mod
    ));
    var require_values = __commonJS({
      "values"(exports) {
        exports.answer = 41;
      }
    });
    var import_values = __toESM(require_values());
    export let _run = () => import_values.answer + 1;
  `)
  is(_run(), 42)
})

// A bundle's Object reflection alias turns the fold on, and the fold took every
// `(0, f)(…)` whose callee is a member or an index for an interop read it had
// replaced (its copy of a callee is never the callee itself), then rebuilt the
// call with an operand an argument: `['()', f, a, b]`, where a call's arguments
// are one operand.
test('jzify: a comma call in a bundle keeps its callee and every argument', () => {
  // esbuild 0.28.2, `--bundle --format=esm`, of `import { add, id, k, mix } from './a.cjs'`
  const bundle = `
    var __create = Object.create;
    var __defProp = Object.defineProperty;
    var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
    var __getOwnPropNames = Object.getOwnPropertyNames;
    var __getProtoOf = Object.getPrototypeOf;
    var __hasOwnProp = Object.prototype.hasOwnProperty;
    var __commonJS = (cb, mod) => function __require() {
      try {
        return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
      } catch (e) {
        throw mod = 0, e;
      }
    };
    var __copyProps = (to, from, except, desc) => {
      if (from && typeof from === "object" || typeof from === "function") {
        for (let key of __getOwnPropNames(from))
          if (!__hasOwnProp.call(to, key) && key !== except)
            __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
      }
      return to;
    };
    var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
      isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
      mod
    ));
    var require_a = __commonJS({
      "a.cjs"(exports, module) {
        module.exports = { add: (a, b) => a + b, id: (x) => x, k: () => 42, mix: (a, b, c) => a * 100 + b * 10 + c };
      }
    });
    var import_a = __toESM(require_a());
    var main = () => (0, import_a.add)(1, 2) * 1e6 + (0, import_a.id)(3) * 1e5 + (0, import_a.k)() * 1e3 + (0, import_a.mix)(4, 5, 6);
    export { main };`
  // a callee that is no interop read: the call stays the comma call it was
  const alias = `var __getOwnPropNames = Object.getOwnPropertyNames;\n`
  const plain = {
    member: `var o = { f(a, b) { return a * 10 + (b === undefined ? 500 : b) } }
      export let main = () => (0, o.f)(1, 2)`,
    'three arguments': `var o = { f(a, b, c) { return a * 100 + (b === undefined ? 5000 : b * 10) + (c === undefined ? 7000 : c) } }
      export let main = () => (0, o.f)(1, 2, 3)`,
    'no argument': `var o = { f() { return 42 } }
      export let main = () => (0, o.f)()`,
    index: `var o = { f(a, b) { return a * 10 + (b === undefined ? 500 : b) } }
      export let main = () => { let k = 'f'; return (0, o[k])(1, 2) }`,
    'a call in the key': `let run = (cb) => (0, cb[__getOwnPropNames(cb)[0]])(1, 2)
      export let main = () => run({ f(a, b) { return a * 10 + (b === undefined ? 500 : b) } })`,
    'no receiver': `var o = { v: 7, f: function (a, b) { return (this === undefined ? 1000 : 0) + a * 10 + b } }
      export let main = () => (0, o.f)(1, 2)`,
    nested: `var o = { f(a, b) { return a * 10 + (b === undefined ? 500 : b) } }
      var g = (a, b) => a + b
      export let main = () => (0, o.f)((0, g)(1, 0), (0, g)(1, 1))`,
  }
  const programs = { bundle, ...Object.fromEntries(Object.entries(plain).map(([name, src]) => [name, alias + src])) }
  for (const [name, src] of Object.entries(programs)) {
    const want = oracle(src).main()
    for (const optimize of levels(0, 2, 3)) is(run(src, { jzify: true, optimize }).main(), want, `${name}, O${optimize}`)
  }
})

test('jzify: the bundler-helper fold keeps a counted head\'s empty parts', () => {
  // A `for` head is the tuple `[';', init, test, step]`; a bundle's Object
  // reflection alias turns the fold on, and the fold read every `;` as a
  // statement list: dropping the head's empty parts made `for (k = 1; ; )`
  // loop on `k = 1` and `for (; ; k += 1)` test the step.
  const src = `
    var __defProp = Object.defineProperty;
    export let noTest = (n) => { var k; var sum; sum = 0; for (k = 1; ; ) { sum += k; if (sum > n) break; k += 1 } return sum }
    export let noInit = (n) => { var k = 1, sum = 0; for (; k <= n; ) { sum += k; k += 1 } return sum }
    export let stepOnly = (n) => { var k = 1, sum = 0; for (; ; k += 1) { sum += k; if (k >= n) break } return sum }
    export let bare = (n) => { var k = 1, sum = 0; for (;;) { sum += k; if (k >= n) break; k += 1 } return sum }
  `
  const host = oracle(src)
  for (const optimize of ownedLevels(0, 'speed')) {
    const got = run(src, { jzify: true, optimize })
    for (const f of ['noTest', 'noInit', 'stepOnly', 'bare']) is(got[f](10), host[f](10), `${f} O${optimize}`)
  }
})

test('jzify: groups conditional array spread as [...(cond ? a : b)]', () => {
  const exports = runJzify(`export let _run = () => {
    let yes = [1, 2]
    let no = [3]
    let out = [...true ? yes : no]
    return out.length + out[1]
  }`)
  is(exports._run(), 4)
})

// arguments object (test262)
// Implicit `arguments` is synthesized from a rest-params lowering whenever the
// body references the name.

test('arguments: jzify supports no-formal trailing-comma cases', () => {
  const exports = runJzify(`export let _run = () => {
    let assert = (cond, msg) => { if (!cond) throw msg }
    assert.sameValue = (a, b, msg) => { if (a != b && !(a != a && b != b)) throw msg }
    var callCount = 0
    function ref() {
      assert.sameValue(arguments.length, 2)
      assert.sameValue(arguments[0], 42)
      assert.sameValue(arguments[1], 'TC39')
      callCount = callCount + 1
    }
    ref(42, 'TC39',)
    assert.sameValue(callCount, 1)
    return 1
  }`)
  is(exports._run(), 1)
})

test('arguments: default initializer can reference arguments', () => {
  const exports = runJzify(`export let _run = () => {
    function ref(a = arguments.length) { return a }
    return ref() + ref(7) * 10
  }`)
  is(exports._run(), 70)
})

// (a script's alone: strict code binds no `arguments`)
test('arguments: `var arguments` is an ordinary local, not the implicit object', () => {
  is(agreeScript('var arguments; arguments = 7; return arguments'), '7')
})

test('arguments: `let arguments` initializer is honored', () => {
  is(agreeScript('let arguments = 5; return arguments + 1'), '6')
})

test('arguments: implicit object still works alongside an unrelated function', () => {
  const exports = runJzify(`export let _run = () => { let g = function(){ return arguments.length }; return g(1,2,3) }`)
  is(exports._run(), 3)
})

test('arguments: Object.keys sees every rest-array index in nested functions', () => {
  const exports = runJzify(`export let _run = () => {
    function keys(x, y, z) { return Object.keys(arguments).join(',') }
    return keys(1, 2) + ':' + keys(1, 2, 3, 4)
  }`)
  is(exports._run(), '0,1:0,1,2,3')
})
