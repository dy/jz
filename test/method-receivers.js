import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { onWasi, levels, ownedLevels } from './_matrix.js'
import { oracle, funcWat, jz, compile } from './util.js'

// A builtin-named method through a receiver of no known kind: an own property
// of the name shadows the builtin, on an array (also one a growth relocated),
// an object or a dictionary; a plain array takes the builtin without a lookup,
// and the speed tier looks the rest up by a prehashed key.
test('method receiver: own properties shadow an array builtin through an unknown receiver', () => {
  const SRC = `const put = (out, x) => { out.push(x); return out.length }
  const mk = () => { const b = { n: 0, length: 0 }; b.push = (x) => { b.n += x; return ++b.length }; return b }
  const pick = (k) => {
    if (k === 0) return []
    if (k === 1) { const a = [1, 2]; a.loc = 7; return a }
    if (k === 2) { const a = []; a.push = (x) => 100 + x; return a }
    if (k === 3) { const a = []; for (let i = 0; i < 40; i++) a.push(i); a.push = (x) => 200 + x; return a }
    if (k === 4) return mk()
    const d = {}; d['push'] = (x) => 300 + x; d.length = 0; return d
  }
  export const f = (k) => { const r = pick(k); let s = 0; for (let i = 0; i < 3; i++) s += put(r, i); return s * 1000 + r.length }`
  const host = oracle(SRC)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const ex = jz(SRC, { optimize }).exports
    for (let k = 0; k <= 5; k++) is(ex.f(k), host.f(k), `O${optimize}: receiver ${k}`)
  }
  const text = compile(SRC, { optimize: 3, wat: true }), put = funcWat(text, 'put'), asked = funcWat(text, '__own_push')
  is(put.split('$__own_push').length, 2, 'speed: the site asks the one question of the name, once')
  ok(/\$__dyn_get_(expr_)?t_h\s/.test(asked) && !/\$__(dyn_get_expr|str_hash)[\s)]/.test(asked), 'speed: one prehashed probe, no key hash per call')
})

test('method receiver: internal emitter keys and getter names are ordinary callable properties', () => {
  if (onWasi()) return // host callbacks use the JS interop boundary
  const keys = ['[]', '[]=', 'slice#view', 'raw', 'byteLength', 'buffer', 'size']
  const src = keys.map((key, i) => `export function f${i}(o) { return o[${JSON.stringify(key)}](2) }`).join('\n')
    + '\nexport function typed() { return new Uint8Array(2).length }'
  for (const optimize of levels(0, 1, 2, 3)) {
    const functions = jz(src, { optimize }).exports
    for (const [i, key] of keys.entries()) {
      const receiver = { value: 7, [key](x) { return this.value + x } }
      is(functions[`f${i}`](receiver), 9, `O${optimize}: ${key}`)
    }
  }
})

test('method receiver: builtin getters do not become callable methods', () => {
  const receivers = ['new Uint8Array(4)', 'new Uint8Array(4)', 'new Map()', 'new Set()']
  const keys = ['byteLength', 'buffer', 'size', 'size']
  const src = receivers.map((receiver, i) => `export function f${i}() {
    const o = ${receiver}; let count = 0
    try { o[${JSON.stringify(keys[i])}](++count); return -1 }
    catch (e) { return e.name === 'TypeError' ? count : -2 }
  }`).join('\n')
  for (const optimize of levels(0, 1, 2, 3)) {
    const functions = jz(src, { optimize }).exports
    for (let i = 0; i < receivers.length; i++) is(functions[`f${i}`](), 1, `O${optimize}: ${receivers[i]}.${keys[i]}`)
  }
})

const cases = {
identity: `const o={v:3,m(){'use strict';return this}}; const m=o.m; return [o.m()===o,m()===undefined,m.call(null)===null,m.call(false)===false,m.call(0)===0,m.call()===undefined,m.apply()===undefined]`,
ordering: `let o={v:3,m(x){return this.v+x}}, p={v:7,m:o.m}; let k='m'; return [o.m((o=p,1)),o[k]((o={v:9,m:p.m},2)),o[k]?.((o=p,3))]`,
args: `const o={v:3,m(...xs){let s=this.v;for(const x of xs)s+=x;return s}};const m=o.m;return [o.m(1,2,3,4,5,6,7,8),o.m(...[1,2]),m.apply({v:8},[1,2]),m.call({v:4},2,3)]`,
accessor: `const o={v:7,get m(){return this.v},set m(x){this.v=x}};o.m=8;return [o.m,o.v]`,
coercion: `const o={v:7,toString(){return ''+this.v},valueOf(){return this.v}};return [String(o),Number(o),o+1]`,
callbacks: `const o={m(){'use strict';return this===undefined}};return [[1,2].map(o.m),new Float64Array([1,2]).map(o.m)[0]]`,
forwarded: `const o={v:9,m(){return this.v}};const a={v:4,m:o.m};return a.m()`,
opt_null: `let count=0;const o={v:8,m(x){return this.v+x}};const z=null;return [z?.m?.(++count),o?.m?.(1),o.missing?.(++count),count]`,
reentry:`const o={v:3,m(f){f();return this.v}},p={v:7,m:o.m};return o.m(()=>p.m(()=>0))`,
gen:`const o={v:3,*m(){yield this.v;yield this.v+1}};const p={v:7,m:o.m};const a=o.m(),b=p.m();return [a.next().value,b.next().value,a.next().value,b.next().value,a.next().done,b.next().done]`,
async:`const o={v:3,async m(){await 0;return this.v}};const m=o.m;return [await o.m(),await m.call({v:8})]`,
arrow:`const o={v:3,m(){return ()=>this.v}};const m=o.m;return [o.m()(),m.call({v:8})()]`,
abi:`function add(a,b){return a+b}const o={v:3,m(x){return this.v+x}};const fs=[x=>x*2,add,o.m];return [fs[0](4),fs[1](2,5),o.m(4),fs[2].call({v:7},5)]`,
get_method:`const o={v:3,m(){return this.v}},p={v:7,get m(){return o.m}};return p.m()`,
};
for (const [name, body] of Object.entries(cases)) test(`method receiver: ${name}`, async () => {
  const src = `export ${name === 'async' ? 'async ' : ''}function f(){${body}}`
  const native = new Function('"use strict";' + src.replace('export ', '') + ';return f')()
  const compiled = jz(src).exports.f
  for (let i = 0; i < 2; i++) is(await compiled(), await native(), name)
})

test('method receiver: detached generator observes undefined', () => {
  const src = `export function f() {
    let seen = null
    const m = {*m() {'use strict'; seen = this}}.m
    const it = m()
    const before = seen === null
    const first = it.next(), last = it.next()
    return [before, seen === undefined, first.done, first.value, last.done]
  }`
  is(jz(src).exports.f(), [true, true, true, undefined, true])
})

test('method receiver: guarded class results keep their value representation', () => {
  const src = `class Result {
    array() { return [3, 5] }
    typed() { return new Float64Array([7, 11]) }
    object() { return {v:13} }
    string() { return 'guarded' }
    bool() { return true }
    bigint() { return 17n }
    word() { return 4294967295 }
  }
  export function f(present) {
    const r = present ? new Result() : null
    return [r.array()[1], r.typed()[1], r.object().v, r.string(),
      typeof r.bool(), r.bool(), typeof r.bigint(), r.bigint(), r.word()]
  }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    is(f(1), [5, 11, 13, 'guarded', 'boolean', true, 'bigint', 17n, 4294967295])
    throws(() => f(0), TypeError)
  }
})

test('method receiver: an in-bounds array element can still be nullish', () => {
  const src = `class C { value() { return 1 } get x() { return 2 } }
    export function f(present, getter) {
      const a = [new C(), present ? new C() : null]
      let sum = 0
      for (let i = 0; i < a.length; i++) sum += getter ? a[i].x : a[i].value()
      return sum
    }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    is(f(1, 0), 2)
    is(f(1, 1), 4)
    throws(() => f(0, 0), TypeError)
    throws(() => f(0, 1), TypeError)
  }
})

test('method receiver: ABI resets between compiles', () => {
  const plain = 'export function f(n){const fs=[x=>x+1,x=>x*2];return fs[n&1](n)}'
  const before = compile(plain)
  is(jz('export function f(){const o={v:3,m(){return this.v}};return o.m()}').exports.f(), 3)
  is(compile(plain), before)
  is(compile(plain), before)
  ok(!compile(plain, {wat:true}).includes('$__this'))
})

test('method receiver: captured iterator operations keep the protocol receiver', () => {
  for (const pattern of ['[]', '[a,b]', '[...a]']) {
    const body = `let log='';
      const iterator={i:0,next(){log+='n'+this.i;return {value:++this.i,done:this.i>2}},
        return(){log+='r'+this.i;return {}}};
      const methods={open(){log+='o';return this.it}};
      const source={it:iterator,[Symbol.iterator]:methods.open};
      let ${pattern}=source;return log+'|'+iterator.i`
    is(jz(`export function f(){${body}}`).exports.f(), new Function(body)(), pattern)
  }
})

test('method receiver: spread callback arguments retain thisArg', () => {
  const body = `const o={n:2,m(x){return x===this.n}};
    return [[1,2].some(...[o.m,o]),[1,2].find(...[o.m,o]),
      new Uint8Array([1,2]).every(...[o.m,o]),[1,2].map(...[o.m,o])]`
  is(jz(`export function f(){${body}}`).exports.f(), new Function(body)())
})

test('method receiver: optional calls retain the reference through a continuation', () => {
  const { f } = jz(`export function f() {
    const a = {b(x = 0, y = 0) {return {c: this._b.c + x + y}}, _b: {c:42}}
    const absent = {b:null}
    let n = 0
    return [a?.b().c, (a?.b)().c, a.b?.().c, (a.b)?.().c,
      a?.b?.().c, (a?.b)?.().c, a.b?.(2, 3).c, a.b?.(...[4, 5]).c,
      absent.b?.(++n).c, n]
  }`).exports
  is(f(), [42, 42, 42, 42, 42, 42, 47, 51, undefined, 0])
})

test('method receiver: timer trampolines pass an undefined receiver', async () => {
  if (onWasi()) return
  const { start, seen } = jz(`let seenTimeout = false, seenFrame = false
    const o = {
      timeout() {seenTimeout = this === undefined},
      frame(t) {seenFrame = this === undefined && t > 0}
    }
    export function start() {setTimeout(o.timeout, 0); requestAnimationFrame(o.frame)}
    export function seen() {return [seenTimeout, seenFrame]}
  `).exports
  start()
  await new Promise(resolve => setTimeout(resolve, 80))
  is(seen(), [true, true])
})

test('method receiver: collection callbacks use their explicit thisArg', () => {
  for (const arr of ['[1,2,3]', 'new Float64Array([1,2,3])', 'new Int16Array([1,2,3])', '[]', 'new Float64Array(0)'])
    for (const method of ['map', 'filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'forEach']) {
      const body = `const o={n:2,s:0,m(x){this.s+=x;return x===this.n}};
        const r=${arr}.${method}(o.m,o);return [${method === 'forEach' ? '0' : 'r'},o.s]`
      const want = new Function('"use strict";' + body)()
      is(jz(`export function f(){${body}}`).exports.f(), want, arr + '.' + method)
    }
  const body = `const o={v:4,s:0,m(x,k,a){this.s+=x+k+a.size}};
    new Map([[1,2],[3,4]]).forEach(o.m,o);
    new Set([1,2]).forEach(o.m,o);
    return [o.s,Array.from([1,2],{m(x){return x+this.v}}.m,o)]`
  is(jz(`export function f(){${body}}`).exports.f(), new Function('"use strict";' + body)())
})

test('method receiver: thisArg evaluates before callback validation, even on empty inputs', () => {
  const body = `let n=0;const o={m(x){return this.v+x}};
    const a=[1].map(o.m,(n++,{v:2}));
    const b=[1].map(x=>x*2,(n++,{v:4}));
    const c=Array.from([3],undefined,n++);
    try{[].map(null,n++)}catch(e){n+=e.name==='TypeError'?10:100}
    return [a,b,c,n]`
  is(jz(`export function f(){${body}}`).exports.f(), new Function('"use strict";' + body)())
})

test('method receiver: proven closure calls keep argument order without a receiver slot', () => {
  const body = `let n=0;const box={f:x=>x*2};
    const value=box.f.call((n=n*10+1),(n=n*10+2));return [value,n]`
  for (const strict of [false, true])
    is(jz(`export const f=()=>{${body}}`, {strict}).exports.f(), [24,12])
})


test('method receiver: optional builtin calls prove the receiver family before arguments', () => {
  const src = `export function f(k) {
    let n = 0
    const values = [NaN, 1n, false, 0, null, undefined, 'ban', ['ban'], [],
      new Uint8Array([1]), {}, {indexOf(x) {return x === 'ban' ? 42 : -1}}]
    const value = values[k]?.indexOf?.((n++, 'ban'))
    return [value, n]
  }`
  const native = new Function(src.replace('export ', '') + ';return f')()
  for (const optimize of ownedLevels(0, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    for (const k of [0, 0, 6, 7, 8, 9, 10, 11, 4, 5, 1, 2, 3, 6])
      is(f(k), native(k), `O${optimize}, receiver ${k}`)
  }
})

test('method receiver: nonoptional missing builtins evaluate arguments then throw', () => {
  const src = `export function f(k) {
    let n = 0
    const values = [NaN, 1n, false, 0, {}, 'ban', ['ban']]
    try {return [values[k].indexOf((n++, 'ban')), n]}
    catch(e) {return [e.name, n]}
  }`
  const native = new Function(src.replace('export ', '') + ';return f')()
  for (const optimize of ownedLevels(0, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    for (const k of [0, 0, 1, 2, 3, 4, 5, 6, 0]) is(f(k), native(k), `O${optimize}, receiver ${k}`)
  }
})

test('method receiver: search arguments run once before length and position conversion', () => {
  for (const method of ['indexOf', 'lastIndexOf', 'includes']) {
    const src = `export function f(n) {
      let count = 0
      const a = []
      for (let i = 0; i < n; i++) a.push(i)
      const from = {valueOf() {return count}}
      const found = a.${method}((count++, 2), from)
      return [found, count]
    }`
    const native = new Function(src.replace('export ', '') + ';return f')()
    const { f } = jz(src).exports
    for (const n of [0, 0, 1, 4, 0]) is(f(n), native(n), `${method}, length ${n}`)
  }
})


test('method receiver: optional call does not make its property read optional', () => {
  for (const call of ["values[k].indexOf((n++, 'a'))", "values[k].indexOf?.((n++, 'a'))"]) {
    const src = `export function f(k) {
      let n = 0
      const values = [null, undefined, NaN, 'a']
      try {return [${call}, n]} catch(e) {return [e.name, n]}
    }`
    const native = new Function(src.replace('export ', '') + ';return f')()
    for (const optimize of ownedLevels(0, 2, 3)) {
      const { f } = jz(src, { optimize }).exports
      for (const k of [0, 0, 1, 2, 3, 0]) is(f(k), native(k), `O${optimize}, receiver ${k}`)
    }
  }
})


test('method receiver: inherited object methods accept erased receiver families', () => {
  const src = `const values = [{}, JSON.parse('{"x":1}'), 'ab', [3], 7, NaN, true, 1n]
    export function f(i, key) {return values[i].hasOwnProperty(key)}`
  const native = new Function(src.replace('export ', '') + ';return f')()
  const f = jz(src).exports.f
  for (const i of [0, 0, 1, 2, 3, 4, 5, 6, 7, 0])
    for (const key of ['x', '0', 'length', 'missing', 'toString'])
      is(f(i, key), native(i, key), `receiver ${i}, key ${key}`)
})


test('method receiver: host-import signatures retain external object results', () => {
  if (onWasi()) return
  const source = `import { make, offset } from 'env'
    export function f(n) {const o = make(n); return o.value + offset}`
  const imports = {env: {make: n => ({value: n * 2}), offset: 3}}
  const f = jz(source, {imports}).exports.f
  for (const n of [0, 0, 7, -1, 0]) is(f(n), n * 2 + 3)
})


test('method receiver: union dispatch preserves block callback kinds and evaluation order', () => {
  const src = `let calls=0,log='';
    function pick(k){log+='r';return k===0?null:k===1?'aa':
      {replace(pattern,fn){log+='o';return fn('z')}}}
    export function f(k){calls=0;log='';
      const result=pick(k)?.replace((log+='p','a'),m=>{calls++;log+='c';return m+'!'});
      return [result,calls,log]}`
  const js = new Function(src.replace('export ', '') + ';return f')()
  const regex = `function rewrite(s){return s.replace(/(?<first>a)/,'[$<first>]')}
    export function f(k){return rewrite(k?'ab':[])}`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const k of [0, 1, 1, 2, 0]) is(f(k), js(k), `${optimize}: ${k}`)
    is(jz(regex, { optimize }).exports.f(1), '[a]b')
  }
})

test('method receiver: union families omit unreachable typed dispatch', () => {
  const src = `function cut(s){return s.slice(1)}
    export function f(k){return cut(k?'abc':[1,2,3])}`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const k of [1, 1, 0, 1, 0]) is(f(k), k ? 'bc' : [2,3])
    const wat = compile(src, { optimize, wat:true })
    ok(!wat.includes('(func $__typed_slice'), 'Array|String does not emit typed slicing')
  }
  const { f } = jz(`function cut(s){return s.slice(1)}
    export function f(k){return cut(k?new Uint8Array([1,2,3]):[4,5,6])}` ).exports
  is(Array.from(f(1)), [2,3]); is(f(0), [5,6])
})

test('method receiver: union collection callbacks use their registered family', () => {
  const src = `function sum(x){let s=0;x.forEach(v=>{s+=v});return s}
    function text(x){return x.toString()}
    export function f(k){return sum(k===0?[1,2]:k===1?new Uint8Array([3,4]):
      k===2?new Set([5,6]):new Map([[0,7],[1,8]]))}
    export function str(k){return text(k?'abc':[1,2])}`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f, str } = jz(src, { optimize }).exports
    for (const k of [0, 1, 1, 2, 3, 0]) is(f(k), [3,7,11,15][k])
    is(str(0), '1,2'); is(str(1), 'abc')
  }
})


test('method receiver: grouped optional methods preserve chain boundaries and argument order', () => {
  for (const call of [
    '(get()?.indexOf)(arg())', '(get()?.indexOf)?.(arg())',
    '(get()?.[method])(arg())', '(get()?.[method])?.(arg())',
    '(get()?.inner?.indexOf)(arg())', '(get()?.inner.indexOf)(arg())',
    '(get()?.inner?.indexOf)?.(arg())',
  ]) {
    const source = `export function f(k) {
      let order=0; const method='indexOf';
      const custom={indexOf(x){order=order*10+4;return this.value+x},value:40};
      const values=[null,undefined,{},'ab',[2],custom,
        {inner:null},{inner:custom},{inner:'ab'},
        {get indexOf(){order=order*10+3;return custom.indexOf},value:50}];
      const get=()=>{order=order*10+1;return values[k]};
      const arg=()=>{order=order*10+2;return 2};
      try {return [${call},order]} catch(e){return [e.name,order]}
    }`
    const ref = new Function(source.replace('export ', '') + ';return f')()
    for (const optimize of levels(0, 2, 3)) {
      const {f}=jz(source,{optimize}).exports
      for (const k of [0,0,1,2,3,4,5,6,7,8,9,0])
        is(f(k),ref(k),`O${optimize}, ${call}, receiver ${k}`)
    }
  }
})

// Where a Map's or a Set's method is read by a computed key somewhere, a
// computed read on a receiver of no known kind asks the method-value reader
// only for a Map or a Set (module/array.js, the speed tier): an array, a typed
// array, an object or a string reads its key as any computed read does.
test('method receiver: a computed read beside a collection method reader takes the plain read for other receivers', () => {
  const SRC = `const m = new Map([['a', 1]]), st = new Set([3])
  const recvs = [m, st, [10, 20, 30], new Uint8Array([7, 8, 9]), new Float64Array([1.5, 2.5]), { a: 5, get: 9, 0: 'zero' }, 'str', 42]
  const keys = ['get', 'has', 'size', 'a', 0, 1, '1', 'length', 'add', 'nope', 2]
  export const reads = (n) => { let out = ''
    for (let i = 0; i < recvs.length; i++) { const r = recvs[(i + n) % recvs.length]
      for (const k of keys) { let v; try { v = r[k] } catch (e) { v = 'throw' } out += (typeof v === 'function' ? 'fn' : String(v)) + ',' } }
    return out.length + ':' + out.slice(n * 3, n * 3 + 80) }
  export const call = (n) => { const r = n % 2 ? m : st, k = n % 2 ? 'get' : 'has'; return String(r[k].call(r, n % 2 ? 'a' : 3)) }
  export const sum = (n) => { const t = n % 2 ? new Uint8Array([1, 2, 3, 4]) : [5, 6, 7, 8], idx = ['0', 1, '2', 3]; let s = 0; for (let i = 0; i < 4; i++) s += t[idx[i]]; return s }`
  const host = oracle(SRC)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const ex = jz(SRC, { optimize }).exports
    for (const n of [0, 1, 2, 5]) for (const f of ['reads', 'call', 'sum']) is(ex[f](n), host[f](n), `O${optimize}: ${f}(${n})`)
  }
  const sum = funcWat(compile(SRC, { optimize: 3, wat: true }), 'sum')
  ok(/br_computed/.test(sum) && /__typed_idx|__dyn_get|__arr_prop/.test(sum), 'speed: the reader for a collection, the plain read beside it')
})

// An argument the call leaves out is undefined, spread from an empty list too, and one past what the method takes is
// evaluated and dropped: `m.set(k)` and `n.toFixed(...[1], 2)` had stopped the compiler.
test('method receiver: a builtin\'s method takes what the call leaves out as undefined', () => {
  const programs = {
    'a map\'s key alone': 'const m = new Map(); m.set(3); m.set("a key of some length"); return [m.size, m.get(3), m.has(3), m.has("a key of some length")].join()',
    'a key of the run': 'const m = new Map(), k = "a key of length " + m.size; m.set(k); return m.size + ":" + m.has(k)',
    'deleted by an empty spread': 'const x = new Set([1, undefined]); return x.delete(...[]) + ":" + x.size',
    'an argument past the last': 'const n = 1.25; return n.toFixed(...[1], 2)',
    'an own property of no name': 'const x = { undefined: 1 }, y = { a: 1 }; return x.hasOwnProperty() + ":" + y.hasOwnProperty()',
    'a function\'s own `call`': 'const g = (a) => a + 1; g.call = (a) => a * 10; return g.call(3) + ":" + g(3)',
  }
  for (const [name, body] of Object.entries(programs)) {
    const src = `export const f = () => { ${body} }`, want = oracle(src).f()
    for (const optimize of levels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.f(), want, `${name} at ${optimize}`)
  }
})
