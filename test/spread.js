// Comprehensive spread operator tests
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { run, oracle, funcWat, jz, compile } from './util.js'
import { belowOpt, levels, onWasi } from './_matrix.js'

test('spread: keyless primitives retain closed layouts and source effects', () => {
  const source = `let order = 0
    function source(n) {
      order = order * 10 + 2
      if (n < 0) throw 19
      if (n === 0) return null
      if (n === 1) return undefined
      if (n === 2) return false
      if (n === 3) return 42
      return 7n
    }
    export function f(n) {
      order = 0
      try {
        const o = { first: (order = order * 10 + 1), ...source(n), last: (order = order * 10 + 3) }
        return [Object.keys(o).join(','), o.first, o.last, order]
      } catch (e) { return ['throw', e, order] }
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = run(source, { optimize }).f, ref = oracle(source).f
    for (const n of [0, 0, 1, 2, 3, 4, -1, 0, 4])
      is(f(n), ref(n), `O${optimize}: source ${n}, including reuse after throw`)
  }
  const closed = `function source(n) {
    if (n === 0) return null
    if (n === 1) return undefined
    if (n === 2) return false
    if (n === 3) return 42
    return 7n
  }
  export function f(n) { return {first: 1, ...source(n), last: 3} }`
  const wat = compile(closed, { optimize: { level: 2, watr: false }, wat: true })
  ok(!/\$__(?:dyn_get|hash_new|obj_clone|view_copy)/.test(wat), 'keyless sources need no dictionary or copying runtime')
})

test('spread: the empty result is fresh for every keyless primitive', () => {
  for (const value of ['null', 'undefined', 'false', '0', '-0', 'NaN', 'Infinity', '7n']) {
    const source = `export function f() {
      const a = {...${value}}, b = {...${value}}
      a.x = 9
      return [Object.keys(b).length, 'x' in b, a === b, a.x]
    }
    export function rest() {
      try { const {...o} = ${value}; return Object.keys(o).length }
      catch (e) { return 'throw' }
    }`
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = run(source, { optimize }), ref = oracle(source)
      is(got.f(), ref.f(), `O${optimize}: ${value}`)
      is(got.rest(), ref.rest(), `O${optimize}: rest of ${value}`)
    }
  }
})

test('spread: strings and objects beside keyless primitives retain their keys', () => {
  const source = `const pick = n => n === 0 ? undefined : n === 1 ? 'ab' : n === 2 ? { x: 7 } : false
    export function f(n) { const o = {...pick(n), last: 9}; return JSON.stringify(o) }
    export function rest(n) {
      try { const {...o} = pick(n); return JSON.stringify(o) }
      catch (e) { return 'throw' }
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = run(source, { optimize }), ref = oracle(source)
    for (const n of [0, 0, 1, 2, 3, 0]) for (const name of ['f', 'rest'])
      is(got[name](n), ref[name](n), `O${optimize}: ${name}(${n})`)
  }
})

test('spread: a guarded nullable source keeps its nested field layout', () => {
  const source = `const parts = n => n.length > 1 ? {offset: 0, addr: n[0], value: n[1]} : null
    const wrap = n => {
      const p = parts(n)
      if (!p) return null
      return {parts: {...p, value: n[2]}}
    }
    export const f = s => {
      const p = wrap(JSON.parse(s))
      return JSON.stringify(p.parts.addr)
    }`
  const ref = oracle(source).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(source, { optimize }).exports.f
    for (const value of [[['local.get', '$o'], 1, 2], ['word', null, false], [0, 4, 5]]) {
      const input = JSON.stringify(value)
      is(f(input), ref(input), `nested read at O${optimize}: ${input}`)
    }
  }
})

test('spread: source presence belongs to each copy before and after reassignment', () => {
  const source = `const part = n => n > 0 ? {value: n} : null
    export function f(n) {
      let p = part(n)
      const before = {...p, at: 1}
      if (!p) return [Object.keys(before).join(','), before.at]
      const guarded = {...p}
      p = null
      const after = {...p, at: 2}
      return [guarded.value, Object.keys(before).join(','), before.value,
        Object.keys(after).join(','), after.at]
    }`
  const ref = oracle(source).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(source, { optimize }).exports.f
    for (const n of [-1, 0, 1, 7]) is(f(n), ref(n), `copy presence at O${optimize}, n=${n}`)
  }
})

// SPREAD IN ARRAY LITERALS

test('spread: [...arr] basic', () => {
  const { f } = run(`export let f = () => {
    let a = [1, 2, 3]
    let b = [...a]
    return b.length
  }`)
  is(f(), 3)
})

test('spread: [...a, ...b] concatenate', () => {
  const { f } = run(`export let f = () => {
    let a = [1, 2]
    let b = [3, 4]
    let c = [...a, ...b]
    return c.length
  }`)
  is(f(), 4)
})

test('spread: [...a, 5, ...b] mixed', () => {
  const { f } = run(`export let f = () => {
    let a = [1, 2]
    let b = [4, 5]
    let c = [...a, 3, ...b]
    return c.length
  }`)
  is(f(), 5)
})

test('spread: [...arr] preserves values', () => {
  const { f } = run(`export let f = () => {
    let a = [10, 20, 30]
    let b = [...a]
    return b[0] + b[1] + b[2]
  }`)
  is(f(), 60)
})

test('spread: [...arr] creates new array', () => {
  const { f } = run(`export let f = () => {
    let a = [1, 2]
    let b = [...a]
    b.push(3)
    return a.length
  }`)
  is(f(), 2)  // original unchanged
})

test('spread: empty spread', () => {
  const { f } = run(`export let f = () => {
    let a = []
    let b = [...a]
    return b.length
  }`)
  is(f(), 0)
})

// SPREAD IN FUNCTION CALLS WITH REST PARAMS

test('spread: direct and local calls preserve object aliases and missing arguments', () => {
  for (const declaration of [
    'function write(target) { target.value = "changed"; return target }',
    'const write = target => { target.value = "changed"; return target }',
  ]) {
    const src = `export function f(n) {
      ${declaration}
      const target = { value: 7 }
      const args = n === 0 ? [] : n === 1 ? [target] : [target, 99]
      try { return (write(...args) === target) + '|' + target.value }
      catch (e) { return e.name }
    }`
    const js = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3)) {
      const f = jz(src, { optimize }).exports.f
      for (const n of [0, 1, 1, 2, 0]) is(f(n), js(n), `O${optimize}, ${declaration}, ${n} arguments`)
    }
  }
})

test('spread in call: f(...arr) with rest', () => {
  const { f } = run(`export let f = (...args) => args.length`)
  is(f(...[1, 2, 3]), 3)  // JS-side spread into rest function
})

test('spread in call: mixed args with rest', () => {
  const { f } = run(`export let f = (...args) => args[1]`)
  is(f(10, ...[20, 30]), 20)
})

test('spread in WASM call: f(...arr)', () => {
  // Spread inside WASM code calling rest function
  const { f } = run(`export let f = () => {
    let sum = (...nums) => {
      let s = 0
      for (let i = 0; i < nums.length; i++) s += nums[i]
      return s
    }
    let arr = [1, 2, 3]
    return sum(...arr)
  }`)
  is(f(), 6)
})

test('spread in WASM call: mixed', () => {
  const { f } = run(`export let f = () => {
    let sum = (...nums) => {
      let s = 0
      for (let i = 0; i < nums.length; i++) s += nums[i]
      return s
    }
    let arr = [2, 3]
    return sum(1, ...arr, 4)
  }`)
  is(f(), 10)  // 1+2+3+4
})

test('spread in optional call: fn?.(...args) on non-null callable', () => {
  const { f } = run(`export let f = () => {
    let add = (a, b, c) => a + b + c
    let args = [10, 20, 30]
    return add?.(...args)
  }`)
  is(f(), 60)
})

test('spread in optional call: fn?.(...args) on null short-circuits', () => {
  const { f } = run(`export let f = (n) => {
    let add = (a, b, c) => a + b + c
    let fn = n > 0 ? add : null
    let args = [1, 2, 3]
    return fn?.(...args)
  }`)
  is(f(1), 6)
  is(f(0), undefined)
})

test('spread in optional call: mixed positional + spread args', () => {
  const { f } = run(`export let f = () => {
    let sum4 = (a, b, c, d) => a + b + c + d
    let tail = [3, 4]
    return sum4?.(1, 2, ...tail)
  }`)
  is(f(), 10)
})

test('spread: fixed methods preserve positions, empty arguments and typed views', () => {
  const src = `export function f(k) {
    const args = k === 0 ? [] : k === 1 ? [1] : k === 2 ? [1,2] : k === 3 ? [1,undefined] : [1,2,99]
    const a = new Int32Array([7,8,9,10]).subarray(1)
    const b = new BigInt64Array([7n,9221120237041090562n,9221120245631025152n]).subarray(1)
    return [Array.from(a.slice(...args)), Array.from(a.subarray(...args)),
      a.at(...args), b.at(...args), [7,8,9].slice(...args), 'abcd'.slice(...args),
      'abcd'.substring(...args), Array.from(a.slice(...[1], ...[], 2, ...[99]))]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [2,2,0,1,3,4,0,2]) is(f(k), js(k), `O${optimize}, arguments ${k}`)
  }
})

test('spread: Map.set and Set.add consume one argument list', () => {
  const src = `export function f(k) {
    const args = k === 0 ? [] : k === 1 ? [7] : k === 2 ? [7,true] : [7,9,11]
    const m = new Map(), s = new Set()
    const mr = m.set(...args), sr = s.add(...args)
    return [mr === m, sr === s, m.size, m.get(7), m.has(undefined),
      s.size, s.has(7), s.has(9), s.has(undefined)]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [2,2,0,1,3,0,2]) is(f(k), js(k), `O${optimize}, arguments ${k}`)
  }
})

test('spread: fixed methods share iterable normalization and literal argument lowering', () => {
  const src = `export function f(k) {
    const a = new Int32Array([7,8,9]), maybe = k ? [1,2] : null
    let error
    try { a.at(...new BigInt64Array([1n])) } catch(e) { error=e.name }
    return [Array.from(a.slice(...new Set([1,2]))), Array.from(a.slice(...'12')),
      Array.from(a.slice(...new Uint8Array([1,2]))), Array.from(a.slice(...[,2])),
      new Set(maybe).size, new Map(k ? [[1,2]] : null).size, error]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0,0,1,0]) is(f(k), js(k), `O${optimize}, iterable ${k}`)
  }
  const wat = compile(`export function f(){return new Int32Array([7,8,9]).slice(...[1,2])[0]}`, { wat: true })
  ok(!wat.includes('$__to_num'), 'literal numeric arguments retain their numeric proof')
  const body = funcWat(wat, 'f')
  ok(body && !body.includes('(loop'), 'literal argument list needs no iteration loop')
})

test('spread: fixed methods capture receiver and arguments before conversions', () => {
  const src = `export function f(k) {
    let trace = ''
    const a = new Int32Array([7,8,9]), args = [1]
    const start = { valueOf() { trace += 'v'; return 1 } }
    function receiver() { trace += 'r'; return a }
    function first() { trace += 'a'; return start }
    function tail() { trace += 'b'; if (k === 1) throw 1; return [2] }
    function extra() { trace += 'c'; args[0] = 2; return 99 }
    try {
      const b = receiver().slice(first(), ...tail(), extra())
      const c = a.slice(...args, (args[0] = 0, 3))
      return [trace, Array.from(b), Array.from(c)]
    } catch (e) { return [trace] }
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0,0,1,0]) is(f(k), js(k), `O${optimize}, effects ${k}`)
  }
})

test('spread: fixed methods distinguish missing from explicit undefined arguments', () => {
  const src = `export function f(k) {
    const args = k === 0 ? [1] : k === 1 ? [1,undefined] : []
    const a = new Date(12345678)
    const time = a.setUTCSeconds(...args)
    function add(a,b) { return a === undefined ? 100 : a+b }
    function plus(a,b) { return a+b }
    const reduceArgs = k === 0 ? [add] : [add,undefined]
    const sum = new Int32Array([7,8,9]).reduce(...reduceArgs)
    const nullableArgs = k === 0 ? [plus] : [plus,undefined]
    return [time, sum, new Int32Array([7,8,9]).reduce(...nullableArgs)]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0,0,1,2,0]) is(f(k), js(k), `O${optimize}, omission ${k}`)
  }
})

test('spread: fixed methods retain regex identity and handle missing required arguments', () => {
  const src = `export function f(k) {
    const a = new Int32Array([7,8]), args = k ? [7] : []
    const positions = k ? [1,3] : []
    const cb = x => x+1, callbacks = k ? [cb] : []
    const r = /7/g, text = k ? ['7'] : []
    let typed, array, empty
    try { typed = Array.from(a.map(...callbacks)) } catch(e) { typed = e.name }
    try { array = [7,8].map(...callbacks) } catch(e) { array = e.name }
    try { new Int32Array(0).map(...[]) } catch(e) { empty = e.name }
    return [a.includes(...args), a.indexOf(...args), a.lastIndexOf(...args),
      Array.from(a.with(...positions)), typed, array, empty, r.test(...text), r.test(...text), /undefined/.exec(...[])?.[0]]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0,0,1,0]) is(f(k), js(k), `O${optimize}, required ${k}`)
  }
})

test('spread: nullable receivers throw before spreads and ignore surplus only after evaluation', () => {
  const src = `export function f(k) {
    let trace=''
    const xs=[new Int32Array([7,8])]
    function args(){trace+='a';if(k===2)throw 1;return k===3?null:[1]}
    function extra(){trace+='b';return 9}
    try { const a=xs[k===1?1:0];return [a.at(...args(),...[],extra()),trace] }
    catch(e){return [e===1?'one':e.name,trace]}
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0,0,1,2,3,0]) is(f(k), js(k), `O${optimize}, abrupt ${k}`)
  }
})

test('spread: callbacks validate before empty loops without a function elsewhere in the module', () => {
  const src = `export function f(k) {
    const a = new Int32Array(0), args = k ? [undefined] : []
    try { a.map(...args); return 'returned' } catch(e) { return e.name }
  }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0,0,1,0]) is(f(k), 'TypeError', `O${optimize}, callback ${k}`)
  }
})

test('spread: callback families reject absent and noncallable values before iteration', () => {
  const methods = ['map', 'filter', 'forEach', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'reduce']
  const sources = ['Array.from({length:n},()=>7)', 'new Int32Array(n)', 'new BigInt64Array(n)']
  const src = sources.flatMap((source, c) => methods.map((method, m) => `
    export function f${c}_${m}(k,n) {
      const a=${source}; let calls=0
      const cb=x=>{calls++;return ${c === 2 ? '1n' : '1'}}, args=k===0?[]:k===1?[undefined]:k===2?[null]:k===3?[7]:k===4?[{}]:[cb]
      try { a.${method}(...args); return ['ok',calls] } catch(e) { return [e.name,calls] }
    }`)).join('\n')
  const js = oracle(src)
  for (const optimize of levels(0, 1, 2, 3)) {
    const wasm = run(src, { optimize })
    for (const name of Object.keys(js))
      for (const [k,n] of [[5,2],[5,2],[0,0],[1,0],[2,0],[3,0],[4,0],[1,1],[5,0],[5,2]])
        is(wasm[name](k,n), js[name](k,n), `O${optimize}, ${name}(${k},${n})`)
  }
})

test('callbacks: receiver and reducer seed evaluate before callback validation', () => {
  const src = `export function f(k) {
    let trace=''
    function receiver(){trace+='r';return new Int32Array(0)}
    function callback(){trace+='c';return undefined}
    function seed(){trace+='s';if(k)throw 7;return 1}
    let reduced, mapped, plain, right
    try { receiver().reduce(callback(),seed()) } catch(e) { reduced=e===7?'seven':e.name }
    const reduceTrace=trace;trace=''
    try { receiver().map(callback()) } catch(e) { mapped=e.name }
    const mapTrace=trace;trace=''
    try { [].reduce(callback(),seed()) } catch(e) { plain=e===7?'seven':e.name }
    const plainTrace=trace;trace=''
    try { [].reduceRight(callback(),seed()) } catch(e) { right=e===7?'seven':e.name }
    return [reduced,reduceTrace,mapped,mapTrace,plain,plainTrace,right,trace]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0,0,1,0]) is(f(k), js(k), `O${optimize}, effects ${k}`)
  }
})

test('typed findLast: reverse traversal observes mutations and stops at a match or throw', () => {
  const src = `export function f(n,k) {
    const a=new Int32Array(n),b=new BigInt64Array(n)
    let trace='',bigTrace='',error
    const value=a.findLast((x,i)=>{trace+=i;if(i===2)a[1]=7;return x===7})
    try { b.findLastIndex((x,i)=>{bigTrace+=i;if(k)throw 7;return i===1}) }
    catch(e){error=e}
    return [value,trace,bigTrace,error]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const [n,k] of [[3,0],[3,0],[0,0],[1,0],[3,1],[0,1],[3,0]])
      is(f(n,k), js(n,k), `O${optimize}, reverse ${n}/${k}`)
  }
})

test('spread: bulk push and unshift consume arguments before mutating one captured receiver', () => {
  for (const method of ['push', 'unshift']) {
    const src = `export function f(n,k) {
      let a=[7],target=a,values=[],trace=''
      for(let i=0;i<n;i++)values.push(i)
      function receiver(){trace+='r';return a}
      function tail(){trace+='t';values[0]=9;a=[99];return k?a:[]}
      const length=receiver().${method}(1,...values,tail().length,...values)
      return [a,target,length,trace]
    }
    export function alias(k) {
      let a=[7,8],target=a,b=k?[2,3]:[]
      const length=a.${method}(...(a=b))
      return [a,target,length]
    }
    export function self() {
      const a=[7,8]
      const first=a.${method}(1,...a)
      const length=a.${method}(...a,...a)
      const empty=[],zero=empty.${method}(...empty)
      return [a,first,length,empty,zero]
    }`
    const js = oracle(src)
    for (const optimize of levels(0,1,2,3,'size')) {
      const wasm = run(src, { optimize })
      for (const [n,k] of [[0,0],[0,0],[3,1],[33,0],[1,1],[0,0]])
        is(wasm.f(n,k), js.f(n,k), `${method} O${optimize}, arguments ${n}/${k}`)
      for (const k of [0,0,1,0]) is(wasm.alias(k), js.alias(k), `${method} O${optimize}, alias ${k}`)
      is(wasm.self(), js.self(), `${method} O${optimize}, self alias`)
    }
  }
})

test('spread: bulk mutations retain empty calls, abrupt arguments and tagged values', () => {
  for (const method of ['push', 'unshift']) {
    const src = `export function f(k) {
      const a=[7],empty=[],big=new BigInt64Array(2)
      let calls=0,error
      function later(){calls++;return 8}
      const plain=a.${method}(),zero=a.${method}(...empty)
      try {a.${method}(1,...(k?null:empty),later())} catch(e){error=e.name}
      const length=a.${method}(...big,true,undefined,'')
      return [a,plain,zero,length,calls,error]
    }`
    const js = oracle(src).f
    for (const optimize of levels(0,1,2,3,'size')) {
      const { f } = run(src, { optimize })
      for (const k of [0,0,1,0]) is(f(k), js(k), `${method} O${optimize}, abrupt ${k}`)
    }
  }
})

test('spread: bulk mutations retain relocated receivers across loop iterations', () => {
  for (const method of ['push','unshift']) for (const receiver of ['a','box.a','receiver()']) {
    const src = `export function f(n){
      const a=[],box={a},b=[1,2,3,4]
      function receiver(){return a}
      for(let i=0;i<n;i++)${receiver}.${method}(...b)
      return [a.length,a[n],a[0],a[a.length-1]]
    }`
    const js = oracle(src).f
    for (const optimize of levels(0,1,2,3,'size')) {
      const { f } = run(src, { optimize })
      for (const n of [0,1,16,256,256,0]) is(f(n),js(n),`${method} ${receiver} O${optimize}, growth ${n}`)
    }
  }
})

test('spread: .push(...values)', () => {
  const { f } = run(`export let f = () => {
    let a = [1]
    a.push(2, 3, 4)
    return a.length
  }`)
  is(f(), 4)
})

test('spread: [...a].length after push', () => {
  const { f } = run(`export let f = () => {
    let a = [1]
    a.push(2, 3)
    let b = [...a]
    return b.length
  }`)
  is(f(), 3)
})

// SPREAD IN METHOD CALLS WITH VARIADIC

test('spread: string.concat(...strings)', () => {
  const { f } = run(`export let f = () => {
    let parts = ["b", "c"]
    return "a".concat(...parts).length
  }`)
  is(f(), 3)
})

test('spread: Object.assign(...objects)', () => {
  const { f } = run(`export let f = () => {
    let a = {x: 1}
    let b = {y: 2}
    let c = {z: 3}
    Object.assign(a, b, c)
    return a.x + a.y + a.z
  }`)
  is(f(), 6)
})

test('spread: expression-bodied arrow returns object spread', () => {
  const { f } = run(`export let f = () => {
    let rows = [{x: 1}, {x: 2}]
    let out = rows.map((row) => ({...row, y: row.x + 10}))
    return out[0].y + out[1].y
  }`, { jzify: true })
  is(f(), 23)
})

test('spread: object spread from unknown-schema parameter', () => {
  const { f } = run(`export let f = (row) => {
    let out = {...row, ok: 10}
    return out.ok
  }`, { jzify: true })
  is(f({x: 1}), 10)
})

test('spread: object spread stores explicit boolean properties', () => {
  const { f } = run(`export let f = () => {
    let row = {x: 1}
    let out = {...row, ok: false}
    return out.ok ? 1 : 2
  }`, { jzify: true })
  is(f(), 2)
})

// EDGE CASES

test('spread: nested arrays', () => {
  const { f } = run(`export let f = () => {
    let a = [[1, 2], [3, 4]]
    let b = [...a]
    return b.length
  }`)
  is(f(), 2)
})

test('spread: single element', () => {
  const { f } = run(`export let f = () => {
    let a = [42]
    let b = [...a]
    return b[0]
  }`)
  is(f(), 42)
})

test('spread: chain spreads', () => {
  const { f } = run(`export let f = () => {
    let a = [1]
    let b = [2]
    let c = [3]
    let d = [...[...a, ...b], ...c]
    return d.length
  }`)
  is(f(), 3)
})

test('spread: short local array literals scalarize through spread and reads', () => {
  if (belowOpt(1)) return  // asserts scalarization eliminated array materialization (optimize >= 1)
  const wat = compile(`export let run = (n) => {
    let s = 0
    for (let i = 0; i < n; i++) {
      let a = [i, i+1]
      let b = [i+2, i+3]
      let c = [...a, 99, ...b]
      s = s + c[0] + c[2] + c[4]
    }
    return s
  }`, { wat: true })
  const body = funcWat(wat, 'run')
  ok(!/__arr|__alloc_hdr|__mkptr|__len|__typed_idx/.test(body), 'hot spread concat should not materialize arrays')
})

// OBJECT SPREAD

test('spread: {...obj} basic', () => {
  const { f } = run(`export let f = () => {
    let a = {x: 1, y: 2}
    let b = {...a}
    return b.x + b.y
  }`)
  is(f(), 3)
})

test('spread: {...a, z: 3} add prop', () => {
  const { f } = run(`export let f = () => {
    let a = {x: 1, y: 2}
    let b = {...a, z: 3}
    return b.x + b.y + b.z
  }`)
  is(f(), 6)
})

test('spread: {...a, x: 10} override', () => {
  const { f } = run(`export let f = () => {
    let a = {x: 1, y: 2}
    let b = {...a, x: 10}
    return b.x + b.y
  }`)
  is(f(), 12)
})

test('spread: {...a, ...b} merge', () => {
  const { f } = run(`export let f = () => {
    let a = {x: 1}
    let b = {y: 2}
    let c = {...a, ...b}
    return c.x + c.y
  }`)
  is(f(), 3)
})

test('spread: {...a, ...b} override order', () => {
  const { f } = run(`export let f = () => {
    let a = {x: 1, y: 2}
    let b = {x: 10, y: 20}
    let c = {...a, ...b}
    return c.x + c.y
  }`)
  is(f(), 30)
})

test('spread: {x: 0, ...a} prefix override', () => {
  const { f } = run(`export let f = () => {
    let a = {x: 5, y: 6}
    let b = {x: 0, ...a}
    return b.x + b.y
  }`)
  is(f(), 11)  // a.x overrides the 0
})

test('spread: nested object-literal source schema', () => {
  // Module-level literal trees + spread of nested `.left.required` walks the
  // captured shape (recordGlobalRep + shapeOfObjectLiteralAst) so each spread
  // source resolves a schema instead of falling to runtime.
  const { f } = run(`
    let groups = {
      left: {
        required: {a: 1, b: 2},
        optional: {c: 3}
      },
      right: {
        required: {d: 4},
        optional: {e: 5}
      }
    }
    let merged = {
      ...groups.left.required,
      ...groups.left.optional,
      ...groups.right.required,
      ...groups.right.optional
    }
    export let f = () => merged.a + merged.e
  `)
  is(f(), 6)
})

test('spread: nested var-assigned object-literal source schema with jzify', () => {
  const { f } = run(`
    var groups = {
      left: {
        required: {a: 1, b: 2},
        optional: {c: 3}
      },
      right: {
        required: {d: 4},
        optional: {e: 5}
      }
    }
    var merged = {
      ...groups.left.required,
      ...groups.left.optional,
      ...groups.right.required,
      ...groups.right.optional
    }
    export let f = () => merged.b + merged.d
  `, { jzify: true })
  is(f(), 6)
})

test('spread: var-assigned defaults provide source schema with jzify', () => {
  const { f } = run(`
    var defaults = {x: 1, y: 2}
    export let f = (json) => {
      var merged = {...defaults, ...JSON.parse(json)}
      return merged.x * 10 + merged.y
    }
  `, { jzify: true })
  is(f('{"x":4,"y":7}'), 47)
})

// OBJECT REST DESTRUCTURING

test('spread: let {x, ...rest} = obj', () => {
  const { f } = run(`export let f = () => {
    let o = {x: 1, y: 2, z: 3}
    let {x, ...rest} = o
    return x + rest.y + rest.z
  }`)
  is(f(), 6)
})

test('spread: ({x, ...rest} = obj) assignment', () => {
  const { f } = run(`export let f = () => {
    let o = {x: 1, y: 2, z: 3}
    let x, rest
    ;({x, ...rest} = o)
    return x + rest.y + rest.z
  }`)
  is(f(), 6)
})

test('spread: {a: alias, ...rest} with rename', () => {
  const { f } = run(`export let f = () => {
    let o = {a: 10, b: 20, c: 30}
    let {a: first, ...rest} = o
    return first + rest.b + rest.c
  }`)
  is(f(), 60)
})

test('spread: rest gets only remaining props', () => {
  const { f } = run(`export let f = () => {
    let o = {a: 1, b: 2, c: 3, d: 4}
    let {a, b, ...rest} = o
    return a + b + rest.c + rest.d
  }`)
  is(f(), 10)
})

// Second-class a′: a multi-prop spread `{ ...src, k }` whose source schema is
// unknown at analysis time must be HASH-typed (src/kind.js VT['{}'] → VAL.HASH), so
// its result reads go through the hash path — NOT a schema-slot f64.load that could
// match an UNRELATED ambient schema and OOB/mis-read. Pins the type + the read
// shape; runs under test:wasm.
test('spread: multi-prop unknown-schema spread is HASH — no ambient-schema slot misdispatch', () => {
  // `ambient` registers a schema [extra, other]; if the spread result were
  // mistyped OBJECT, `c.extra` could resolve to ambient slot 0 (a raw f64.load).
  const { f } = run(`
    let ambient = { extra: 0, other: 0 }
    export let f = () => { let src = { a: 1, b: 2 }; let c = { ...src, extra: 7 }; return c.extra * 100 + c.a * 10 + c.b }
  `)
  is(f(), 712) // extra=7, a=1, b=2 — all read from the HASH, none from a schema slot
  const wat = compile(`export let h = (src) => { let c = { ...src, extra: 7 }; return c.extra }`, { optimize: 0, wat: true })
  ok(/\$__hash_new/.test(wat), 'unknown-source multi-prop spread builds a HASH (emitDynamicSpread)')
  ok(/\$__hash_get|\$__dyn_get/.test(wat), 'spread result read uses the HASH/dyn path, not a raw schema slot')
})

test('spread: rest-param spread through export-only unknown callee', () => {
  const src = `export let generate = (fn, N, ...params) => {
    let w = new Float64Array(N)
    for (let i = 0; i < N; i++) w[i] = fn(i, N, ...params)
    return w
  }
  export let invoke = (fn, ...params) => fn(...params)`
  for (const optimize of levels(0, 1, 2, 3)) {
    // No internal caller supplies a known closure: this stays an open call.
    const ex = run(src, { optimize })
    is(Array.from(ex.generate(null, 0)), [], `O${optimize}: zero work never calls null`)
    let name
    try { ex.generate(null, 1) } catch (e) { name = e.name }
    is(name, 'TypeError', `O${optimize}: a non-callable fails when reached`)
    if (onWasi()) continue // Host callbacks belong to the JS boundary.
    const js = oracle(src)
    const a = (i, n, scale = 1, bias = 0) => i * scale + n + bias
    const b = (i, n, ...rest) => rest.reduce((sum, x) => sum + x, i - n)
    for (const args of [[a, 1], [a, 3, 2, 5], [a, 3, 2, 5], [b, 2, 1, 2, 3, 4, 5, 6, 7, 8, 9], [a, 0]])
      is(Array.from(ex.generate(...args)), Array.from(js.generate(...args)), `O${optimize}: repeated and changed callbacks retain argument order`)
    const collect = (...args) => args.map(x => String(x)).join('|')
    for (const args of [[], [1], [false, null, undefined, 'text', 5, 6, 7, 8, 9], []])
      is(ex.invoke(collect, ...args), js.invoke(collect, ...args), `O${optimize}: empty, short and spilled argument lists`)
  }
})

test('unshift: multi-arg inserts in argument order, returns new length', () => {
  // The old emitter silently DROPPED every argument past the first — in the
  // self-compile kernel that broke assemble.js's own `inject.unshift(setBase,
  // ...stores)`, the last byte-parity ordering divergence.
  const r = run(`
    export let go = () => {
      const a = [9]
      const n = a.unshift(1, 2, 3)
      const b = [9, 8, 7]
      b.unshift(0)
      return JSON.stringify(a) + '|' + n + '|' + b.join('')
    }
  `)
  is(r.go(), '[1,2,3,9]|4|0987')
})

test('unshift: spread args land in argument order', () => {
  // Scalar and spread arguments must retain their source order when prepended:
  // `a.unshift(1, ...ys)` yields [1, ...ys, ...a].
  const r = run(`
    export let go = () => {
      const ys = [2, 3]
      const a = [9]
      a.unshift(1, ...ys)
      const b = [9]
      b.unshift(...ys)
      const zs = [5]
      const c = [9]
      c.unshift(1, ...ys, 4, ...zs)
      return JSON.stringify(a) + '|' + JSON.stringify(b) + '|' + JSON.stringify(c)
    }
  `)
  is(r.go(), '[1,2,3,9]|[2,3,9]|[1,2,3,4,5,9]')
})

test('spread into a fixed-arity function fills its parameters from the array', () => {
  const { exports } = jz(`const mat3 = (m, x, y, z) => [x * m[0] + y * m[1] + z * m[2], x * m[3] + y * m[4] + z * m[5], x * m[6] + y * m[7] + z * m[8]]
    const M = [1, 0, 0, 0, 2, 0, 0, 0, 3]
    let add3 = (a, b, c) => a + b * 10 + c * 100
    let pair = (a, b) => [a + 1, b + 1]
    export let a = (v) => mat3(M, ...v)[2]
    export let b = (v) => add3(...v)
    export let c = (v) => add3(1, ...v)
    export let d = (v) => add3(...v, 5)
    export let e = (v) => pair(...v)[1]
    export let f = () => add3(...[7])
    export let g = (lms) => { const [X, Y, Z] = mat3(M, ...lms); return X + Y * 10 + Z * 100 }`)
  is(exports.a([1, 2, 3]), 9)
  is(exports.b([1, 2, 3]), 321)
  is(exports.c([2, 3]), 321)
  is(exports.d([1, 2]), 521)
  is(exports.e([1, 2]), 3)
  ok(Number.isNaN(exports.f()), 'missing parameters are undefined')
  is(exports.g([1, 2, 3]), 941)
})

test('spread into a method: the source is staged once, by its kind', () => {
  // A string source counts characters and reads a character per element; a Set
  // iterates its keys; an unknown source decides at runtime.
  const src = `const app = (a, s) => { a.push(...s); return a.length }
    const pre = (a, s) => { a.unshift(...s); return a.length }
    export let f = () => {
      const r = []
      const a = ['q']; a.unshift(...'xy'); r.push(a.join(''))
      const b = ['q']; b.push(...'xy'); r.push(b.join(''))
      const c = ['q']; c.push(7, ...'xy'); r.push(c.join(''))
      const d = ['q']; d.unshift(7, ...'xy'); r.push(d.join(''))
      const e = ['q']; r.push(app(e, 'xy') + e.join(''))
      const g = ['q']; r.push(pre(g, 'xy') + g.join(''))
      const h = ['q']; const s = new Set([7, 8]); h.unshift(...s); r.push(h.join(''))
      const k = ['q']; k.push(...new Set([7, 8])); r.push(k.join(''))
      return r.join('|')
    }`
  const expected = oracle(src).f()
  for (const optimize of levels(0, 1, 2)) is(jz(src, { optimize }).exports.f(), expected, `O${optimize}`)
})

test('spread into a method: a program without a string of its own compiles', () => {
  // Copying spread elements needs no ToPropertyKey dispatch or incidental
  // string-module dependency.
  const src = `const a = []; for (let i = 0; i < 1000; i++) a.push(i)
    const t = [1, 2]
    const run = (i) => { a.unshift(...t); a.shift(); return a.shift() }
    export let probe = (n) => run(n)`
  for (const optimize of levels(0, 1, 2)) is(jz(src, { optimize }).exports.probe(0), 2, `O${optimize}`)
  const w = compile(src, { wat: true })
  ok(!/__is_str_key/.test(w), 'the loop reads its elements by index')
})

// three.js utils: `function warn(...params) { …; console.warn(message, ...params) }`.
test('spread into console: the arguments print as the values they spread to', () => {
  if (onWasi()) return  // the text goes to fd_write; the js host's print is what this reads
  const src = `function warn(...params) { const message = 'THREE.' + params.shift(); console.warn(message, ...params) }
    export let f = () => { warn('Vector3: bad', 1, 'x', true); warn('alone'); const p = [1.5, 'b']
      console.log(...p); console.log('m', ...p, 'z', ...[]); console.log(...[]); console.error(...p, p.length); return 1 }`
  const lines = []
  const { log, warn, error } = console
  console.log = console.warn = console.error = (...a) => lines.push(a.join(' '))
  try { for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), 1, `O${optimize}`) }
  finally { Object.assign(console, { log, warn, error }) }
  const want = ['THREE.Vector3: bad 1 x true', 'THREE.alone', '1.5 b', 'm 1.5 b z', '', '1.5 b 2']
  is(lines.slice(0, want.length), want)
})

// A spread of sources whose layouts only the summary proves (a parameter every
// caller passes one shape) makes a layout no literal names: every summary names
// it, and the literal's fields read as slots (compile/index.js summarizeProgram).
test('spread: a layout the summary derives types the literal\'s fields', () => {
  const src = `let g = (o) => { let r = {...o, z: 1}; return r.b * 2 + r.z }\nexport let f = (n) => g({a: 1, b: n})`
  for (const optimize of levels(0, 2, 3)) {
    is(jz(src, { optimize }).exports.f(4), oracle(src).f(4), `O${optimize}`)
    ok(!/\$__dyn_get/.test(compile(src, { optimize, wat: true })), `read as slots O${optimize}`)
  }
})

// A spread of such a literal makes another layout, known only once the first is
// named.
test('spread: a spread of a spread\'s result reads its fields as slots', () => {
  const cases = [
    `let inner = (o) => ({ ...o, y: 2 })\nlet outer = (o) => ({ ...inner(o), z: 3 })\nlet use = (o) => o.x + o.y * 10 + o.z * 100\nexport let f = (n) => use(outer({ x: n }))`,
    `let stretch = (opts) => ({ ...opts, frameSize: opts.frameSize * 2, hopSize: 4 })\nlet batch = (data, opts) => (opts?.frameSize ?? 0) + (opts?.hopSize ?? 0) + (opts?.complex ? 1000 : 0) + data\nexport let f = (n) => batch(n, { ...stretch({ frameSize: 8 }), complex: true })`,
    `let inner = (o) => ({ ...o, y: 2 })\nlet outer = (o) => ({ ...inner(o), z: 3 })\nlet outer2 = (o) => ({ ...inner(o), q: 5, z: 4 })\nlet use = (o) => o.x + o.y * 10 + o.z * 100\nexport let f = (n) => use(outer({ x: n })) + use(outer2({ x: n }))`,
  ]
  let deep = `let l0 = (o) => ({ ...o, f0: 1 })\n`
  for (let i = 1; i < 12; i++) deep += `let l${i} = (o) => ({ ...l${i - 1}(o), f${i}: ${i + 1} })\n`
  cases.push(deep + `let use = (o) => o.x + o.f0 * 10 + o.f11 * 100\nexport let f = (n) => use(l11({ x: n }))`)
  for (const src of cases) for (const optimize of levels(0, 2, 3)) {
    is(jz(src, { optimize }).exports.f(4), oracle(src).f(4), `${src.split('\n').pop().slice(18, 60)} O${optimize}`)
    if (!belowOpt(2) && optimize >= 2) ok(!/call \$__dyn_get/.test(compile(src, { optimize, wat: true })), `read as slots O${optimize}`)
  }
})

// An option never set, spread into the options a helper takes
// (`tracker(8, { D: …, ...opts.estimator })`), copies no key: the helper's
// `opts.D` is the number the literal stores, not a value of any kind, and the
// per-bin stride `o += D` adds.
test('spread: a source that is only ever undefined or null copies no key', () => {
  const src = `function tracker(half, opts = {}) {
      let D = opts.D || 96, alpha = opts.alpha ?? 0.7
      const val = new Float64Array((half + 1) * D)
      let frame = 0
      return (mag) => {
        let s = 0
        for (let k = 0, o = 0; k <= half; k++, o += D) { val[o + frame % D] = alpha * mag[k]; s += val[o] }
        frame++
        return s
      }
    }
    function make(opts) { return tracker(8, { D: Math.round(1.5 * opts.fs / opts.hop), ...opts.estimator }) }
    const t = make({ fs: 480, hop: 60 })
    const u = tracker(4, { D: 3, ...(null), ...undefined })
    const m = new Float64Array(9).fill(0.5)
    export let f = (k) => { m[k & 7] = k; return t(m) + u(m) + Object.keys({ a: 1, ...null, ...undefined }).length }
    export let g = (x) => { const o = { a: 1, ...(x > 0 ? { b: x } : undefined) }; return Object.keys(o).join() + (o.b ?? -1) }`
  for (const optimize of levels(0, 2, 3)) {
    const js = oracle(src)
    const { f, g } = jz(src, { optimize }).exports
    for (const k of [1, 2, 3]) is(f(k), js.f(k), `f(${k}) at ${optimize}`)
    for (const x of [0, 2]) is(g(x), js.g(x), `g(${x}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  // The returned tracker closure owns the numeric stride. Exported g also
  // copies a conditional dictionary, whose key-enumeration loops are unrelated.
  const own = compile(src, { optimize: 2, wat: true }).split('\n  (func ').filter(b => /^\$\W?closure\d+\b/.test(b))
  const loops = []
  for (const text of own) for (let at = text.indexOf('(loop'); at >= 0; at = text.indexOf('(loop', at + 1)) {
    let depth = 0, end = at
    do { const c = text[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth && end < text.length)
    loops.push(text.slice(at, end))
  }
  ok(loops.length && loops.every(l => !/call \$__(is_str_key|add_slow|dyn_set)/.test(l)), 'the stride adds as a number')
})

// A spread copies its source's own enumerable properties into a plain object
// (ECMA-262 13.2.5.5 PropertyDefinitionEvaluation, `...AssignmentExpression`:
// OrdinaryObjectCreate(%Object.prototype%), then 7.3.26 CopyDataProperties, a
// [[Get]] of each key in turn): a getter's value under its name, read once; no
// private name; nothing of the class the source is an instance of. An object
// rest is the same copy (8.6.2 RestBindingInitialization).
test('spread: the copy of an instance, or of a value one layout of which has an accessor, is a plain object', () => {
  const src = `let k = 0
    const st = { i: 0, k: 'x' }
    const o1 = { x: 1, y: 2 }
    const g1 = { get x() { k++; return 11 }, y: 3 }
    class P { #h = 4; x = 1; get v() { return this.#h } m() { return 7 } }
    class Q { x = 3; z = 5; m() { return 8 } }
    class R extends Q { w = 6; get g() { return 9 } }
    const pickG = () => st.i ? o1 : g1
    const pickP = () => st.i ? o1 : new P()
    const pickQ = () => st.i ? o1 : new Q()
    const pickR = () => st.i ? new Q() : new R()
    const show = (c) => Object.keys(c).join() + '|' + typeof c.x + '|' + c.x + '|' + c[st.k] + '|' + JSON.stringify(c)
    const both = (f) => { st.i = 0; const a = f(); st.i = 1; const b = f(); st.i = 0; return a + ' ' + b }
    export const getter = () => both(() => { k = 0; const c = { ...pickG() }; const twice = c.x + c.x; return show(c) + '|' + twice + '|' + k })
    export const stored = () => both(() => { k = 0; const c = { ...pickG() }; c.x = 5; c.q = 1; return show(c) + '|' + k + '|' + g1.y })
    export const rest = () => both(() => { k = 0; const { ...r } = pickG(); r.x += 1; return show(r) + '|' + k })
    export const restBut = () => both(() => { k = 0; const { y, ...r } = pickG(); return show(r) + '|' + y + '|' + k })
    export const again = () => both(() => { k = 0; const c = { ...{ ...pickG() } }; return show(c) + '|' + k })
    export const priv = () => both(() => { const c = { ...pickP() }; return show(c) + (c instanceof P) + '|' + typeof c.v + '|' + typeof c.m + '|' + ('m' in c) })
    export const inst = () => both(() => { const c = { ...pickQ() }; return show(c) + (c instanceof Q) + '|' + typeof c.m + '|' + ('m' in c) + '|' + (c.constructor === Q) })
    export const sub = () => both(() => { const c = { ...pickR() }; return show(c) + (c instanceof Q) + (c instanceof R) + '|' + typeof c.m + '|' + typeof c.g + '|' + c.w })
    export const lone = () => { const c = { ...new Q() }, d = { ...new P() }; return show(c) + (c instanceof Q) + typeof c.m + show(d) + (d instanceof P) + typeof d.v + typeof d.m }
    export const through = () => { const f = (o) => { const c = { ...o }; return show(c) + typeof c.m + (c instanceof Q) }; return f(new Q()) + f(o1) }
    export const each = () => { const a = [new Q(), o1, new P(), g1]; let s = ''; for (const o of a) { const c = { ...o }; s += show(c) + typeof c.m } return s }
    export const self = () => { class W { a = 1; copy() { return { ...this } } }; const c = new W().copy(); return show(c) + typeof c.copy }`
  const js = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(js)) is(got[name](), js[name](), `${name} at ${JSON.stringify(optimize)}`)
  }
})

// CopyDataProperties (ECMA-262 7.3.26) reads the source's own keys when the
// literal is evaluated (13.2.5.5 PropertyDefinitionEvaluation). A source whose
// layout the program loses (an export hands it out, a computed key stores into
// it, a key is deleted) has them at run time only: the literal is a dictionary
// to its builder and to every reader of the binding alike.
test('spread: a literal that merges a source of a lost layout holds what the source has', () => {
  const src = `const st = { i: 0, k: 'x' }
    const o = { x: 1, y: 2 }
    const p = { x: 3, y: 4, z: 5 }
    const bag = [o, p]
    export const leak = () => o
    export const leakP = () => p
    const show = (c) => Object.keys(c).join() + '|' + typeof c.x + '|' + c.x + '|' + c[st.k] + '|' + c.a + '|' + JSON.stringify(c)
    export const merged = () => { const c = { a: 0, ...o }; return show(c) + c.x }
    export const mergedAfter = () => { const c = { ...o, a: 0 }; return show(c) + c.y }
    export const two = () => { const c = { ...o, ...p }; return show(c) + c.z }
    export const lone = () => { const c = { ...o }; c.q = 1; return show(c) + o.q }
    export const grown = () => { o.w = 9; const c = { a: 0, ...o }; const r = show(c) + c.w; const kw = 'w'; delete o[kw]; return r }
    export const deleted = () => { const kz = st.i ? 'q' : 'z'; delete p[kz]; const c = { a: 0, ...p }; return show(c) + c.z }
    export const keyed = () => { o[st.k] = 7; const c = { a: 1, ...o }; o.x = 1; return show(c) }
    export const bagged = () => { let s = ''; for (const b of bag) { const c = { a: 2, ...b }; s += show(c) + c.y } return s }`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    // a fresh host module a level: the exports change the sources they share
    const js = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(js)) if (name !== 'leak' && name !== 'leakP') is(got[name](), js[name](), `${name} at ${JSON.stringify(optimize)}`)
  }
})

// OrdinaryHasOwnProperty (ECMA-262 10.1.5, through 20.1.2.13 Object.hasOwn and
// 20.1.3.2 hasOwnProperty) asks the object the literal built: a key a spread
// copied is its own, one a guarded group left out is not, and the literal's
// values are evaluated once.
test('spread: an own-key test of a literal with a spread counts the keys it copied', () => {
  const src = `const st = { i: 0, k: 'x' }
    const o = { x: 1, y: 2 }
    export const copied = () => Object.hasOwn({ a: 0, ...o }, 'x') + '|' + Object.hasOwn({ a: 0, ...o }, 'a') + '|' + Object.hasOwn({ a: 0, ...o }, 'q')
    export const method = () => ({ a: 0, ...o }).hasOwnProperty('y') + '|' + ({ ...o }).hasOwnProperty('x') + '|' + ({ ...o }).hasOwnProperty('a')
    export const guarded = () => Object.hasOwn({ a: 0, ...(st.i && { b: 1 }) }, 'b') + '|' + Object.hasOwn({ a: 0, ...(!st.i && { b: 1 }) }, 'b')
    export const once = () => { let n = 0; const r = Object.hasOwn({ a: n++, ...o }, 'x'); return r + '|' + n }
    export const plain = () => Object.hasOwn({ a: 0, b: 1 }, 'b') + '|' + Object.hasOwn({ a: 0 }, 'b') + '|' + Object.hasOwn({ [st.k]: 1 }, 'x')`
  const js = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(js)) is(got[name](), js[name](), `${name} at ${JSON.stringify(optimize)}`)
  }
})
