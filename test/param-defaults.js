// Parameter defaults run in their function's frame before the body
// (src/function.js frameRoots): every scan of what a function reads, writes,
// captures or reassigns walks them too. Each program below was miscompiled by
// a scan that read only the body; each runs against the host, at every level,
// on fresh module state.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, belowOpt } from './_matrix.js'
import { oracle, wat, jz, compile, funcWat } from './util.js'

const agree = (cases) => {
  for (const [name, src, args] of cases) for (const optimize of levels(0, 2, 3)) {
    const want = oracle(src).value(...args), got = jz(src, { optimize }).exports.value(...args)
    is(Number.isNaN(got) && Number.isNaN(want) ? 'NaN' : got, Number.isNaN(want) ? 'NaN' : want, `${name} O${optimize}`)
  }
}

test('param defaults: captured parameter cells exist before their default closures', () => {
  const cases = [
    [`export function value(w,r,change=()=>{w--}){let sum=0,x=0;while(x<w){
      let k=-r;while(k<=r){let xi=x+k;if(xi<0)xi=0;else if(xi>=w)xi=w-1;sum+=xi;k++}
      change();x++}return [sum,x,w]}`, [[6,1],[6,1],[0,1],[3,0],[6,1]]],
    [`export function value(a=2,get=()=>a,set=v=>{a=v}){
      const before=get();set('next');const text=get();set(undefined);return [before,text,get()]}`,
      [[],[],[0],[null],[undefined],[9],[]]],
    [`export function value(a=2,g=()=>++a,b=g()){return [a,b,g()]}`,
      [[],[],[0],[9],[]]],
    [`export function value(read=()=>b,b=7){b++;return [read(),b]}`,
      [[],[],[undefined,0],[undefined,9],[]]],
    [`export function value(g=()=>g){const old=g;const before=g()===g;g=()=>7;
      return [before,old()===g,g()]}`, [[],[],[]]],
    [`export function value(a=new Int32Array([7]),g=()=>{a=new Int32Array([9])}){
      const before=a[0];g();return [before,a[0]]}`, [[],[],[new Int32Array(0)],[new Int32Array([2,3])],[]]],
    [`export function value(a='abcdefghi',g=()=>{a='z'}){
      const before=a.charCodeAt(0);g();return [before,a.charCodeAt(0)]}`, [[],[],[''],['short'],[]]],
    [`export function value(a=false,g=()=>a){const before=g();a=true;return [before,g()]}`,
      [[],[],[false],[0],[null],[]]],
  ]
  for (const [src, args] of cases) for (const level of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize: { level, sourceInline: false } }).exports.value
    const ref = oracle(src).value
    for (const input of args) is(got(...input), ref(...input), `O${level}: ${src.slice(0,65)}, ${input}`)
  }
})

test('param defaults: loop copies include captures from closure parameter heads', () => {
  const body = `let sum=0,x=0;while(x<w){
    let k=-r;while(k<=r){let xi=x+k;if(xi<0)xi=0;else if(xi>=w)xi=w-1;sum+=xi;k++}
    change();x++}return [sum,x,w]`
  const cases = [
    `export const value=(w,r,change=()=>{w--})=>{${body}}`,
    `export function value(a,b){const run=(w,r,change=()=>{w--})=>{${body}};return run(a,b)}`,
    `function run(w,r,change=()=>{w--}){${body}};export function value(a,b){return run(a,b)}`,
  ]
  for (const src of cases) for (const level of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize: { level, sourceInline: false } }).exports.value
    const ref = oracle(src).value
    for (const input of [[6,1],[6,1],[0,1],[1,0],[3,0],[6,1]])
      is(got(...input), ref(...input), `O${level}, ${input}: ${src.slice(0,50)}`)
  }
})

test('param defaults: retained captures survive repeated, changed and throwing initialization', () => {
  const src = `let held=()=>-1;
    function fail(){throw 9}
    function make(a=3,save=()=>a,b=(a<0?fail():0)){a++;held=save;return a}
    export function value(x){try{return [make(x),held()]}catch(e){return [e,held()]}}`
  for (const level of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize: { level, sourceInline: false } }).exports.value
    const ref = oracle(src).value
    for (const x of [-1,undefined,undefined,-1,8,0,undefined])
      is(got(x), ref(x), `O${level}, input=${x}: prior retained closure survives an initializer throw`)
  }
})

test('param defaults: a default\'s use of a parameter keeps it from the numeric boundary', () => agree([
  // the summary's numeric demand read only bodies (the host coerced 'abc' to NaN)
  ['member use', `export const value = (a, b = a.length) => (a > 0 ? 1 : 2) + b`, ['abc']],
  ['index use', `export const value = (a, i = 1, b = a[i]) => (a > 0 ? 1 : 2) + b`, [[5, 6, 7]]],
  ['concatenation', `export const value = (a, b = a + '!') => (a > 0 ? 1 : 2) + b.length`, ['xy']],
  ['string method', `export const value = (s, n = s.length) => s + n`, ['hey']],
  ['closure', `export const value = (s) => { const f = (a, b = a.length) => (a > 0 ? 1 : 2) + b; return f(s) }`, ['abcd']],
  ['internal', `const f = (a, b = a.length) => (a > 0 ? 1 : 2) + b\nexport const value = (s, t) => f(s) + f(t) * 10`, ['ab', 'cde']],
  // a default runs before an explicit `a = +a` prologue: it reads the host's value
  ['before the prologue', `export const value = (a, n = a.length) => { a = +a; return a + n }`, ['12']],
]))

test('param defaults: a parameter a default reassigns keeps no caller facts', () => agree([
  // the summary took the default's write for straight-line code, or ignored it
  ['kind change', `const f = (a, b = (a = 'x' + a)) => a\nexport const value = (n) => f(n) + '/' + f(n, 0)`, [3]],
  ['exported kind change', `export const value = (a, b = (a = a + 'q')) => a + b.length`, [5]],
  ['closure kind change', `export const value = (n) => { const f = (a, b = (a = [a, a])) => a.length; return f(n) + f(n, 1) }`, [2]],
  // call-site constants and typed lengths described the argument, not the reassigned parameter
  ['constant argument', `const f = (k, b = (k = k + 5)) => k * 2\nexport const value = (n) => f(3) + f(3, 0) * 100 + n`, [0]],
  ['constant loop bound', `const f = (k, b = (k = 7)) => { let s = 0; for (let i = 0; i < k; i++) s += i; return s }\nexport const value = (n) => f(2) + f(2, 1) * 100 + n`, [0]],
  ['typed length', `const f = (a, b = (a = new Float64Array(5))) => a.length\nexport const value = (n) => f(new Float64Array(2)) + f(new Float64Array(2), 0) * 10 + n`, [0]],
  ['typed loop length', `const f = (a, b = (a = new Int8Array(9))) => { let s = 0; for (let i = 0; i < a.length; i++) s += 1; return s }\nexport const value = (n) => f(new Int8Array(3)) + f(new Int8Array(3), 0) * 100 + n`, [0]],
]))

test('param defaults: a default\'s growth, slot writes and captures count', () => agree([
  // an array a default grows kept its call-site length (13013 for 27027)
  ['growth', `const f = (a, n = a.push(7)) => a.length * 10 + a[a.length - 1]\nexport const value = (k) => { const x = [k]; return f(x) + f(x, 0) * 1000 }`, [3]],
  ['growth read in a loop', `const f = (a, n = a.push(5, 6, 7, 8, 9, 10, 11, 12)) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }\nexport const value = (k) => { const x = [k]; return f(x) + x.length }`, [1]],
  // a slot a default writes was taken for an integer constant
  ['slot write', `const o = { v: 1 }\nconst f = (x = (o.v = 2.5)) => x\nexport const value = (n) => { const a = o.v; f(); return a * 10 + o.v + n }`, [0]],
  ['slot accumulation', `const o = { c: 0 }\nconst f = (x = (o.c = o.c + 0.5)) => x\nexport const value = (n) => { for (let i = 0; i < n; i++) f(); return o.c }`, [3]],
  // a closure a default makes captures the parameter's binding, not its value
  ['captured binding', `export const value = (n) => { const f = (a, g = () => a * 2) => { a = a + 1; return g() }; return f(n) }`, [5]],
]))

// A default's kind joins its parameter only where some call lets the default
// run (summary/index.js `defaultRuns`: a missing or possibly undefined
// argument, a spread, a caller the summary cannot see), and the emitter drops
// a default no call lets run. `toArray(array = [], offset = 0)` handed a typed
// array by every caller then stores as into a typed array, not through the
// polymorphic array store the `[]` default used to force.
test('param defaults: a default runs where a call lets it, and only there', () => {
  agree([
    ['every call passes it', `const f = (a, o = 0) => a[o] + 1\nexport const value = () => f(new Float32Array([5, 6]), 1) + f(new Float32Array([7]), 0)`, []],
    ['a call omits it', `const f = (a, o = 1) => a[o] + 1\nexport const value = () => f(new Float32Array([5, 6])) + f(new Float32Array([7, 8]), 0)`, []],
    ['undefined passed', `const f = (a, o = 1) => a[o] + 1\nexport const value = () => f(new Float32Array([5, 6]), undefined) + f(new Float32Array([7, 8]), 0)`, []],
    ['a possibly undefined local passed', `const f = (a, o = 1) => a[o] + 1\nexport const value = (k) => { let i; if (k > 5) i = 0; return f(new Float32Array([5, 6]), i) }`, [1]],
    ['forwarded through a wrapper', `const f = (a, o = 1) => a[o] + 1\nconst g = (a, o) => f(a, o)\nexport const value = () => g(new Float32Array([5, 6])) + g(new Float32Array([7, 8]), 0)`, []],
    ['the host omits it', `export const value = (a = 5, b = 7) => a * 10 + b`, []],
    ['a spread call', `const f = (a, o = 1) => a[o] + 1\nexport const value = () => { const args = [new Float32Array([5, 6])]; return f(...args) }`, []],
    ['a default of another kind, one caller', `class V { constructor() { this.x = 1; this.y = 2 } toArray(array = [], offset = 0) { array[offset] = this.x; array[offset + 1] = this.y; return array } }\nexport const value = () => { const a = new Float32Array(4); new V().toArray(a, 2); return a[2] * 10 + a[3] }`, []],
    ['a default of another kind, both ways', `class V { constructor() { this.x = 1; this.y = 2 } toArray(array = [], offset = 0) { array[offset] = this.x; array[offset + 1] = this.y; return array } }\nexport const value = () => { const a = new Float32Array(4); new V().toArray(a, 2); const b = new V().toArray(); return a[2] * 10 + a[3] + b.length * 100 + b[1] * 1000 }`, []],
    ['a callee only the default reaches', `const mk = () => 9\nconst f = (a, o = mk()) => a + o\nexport const value = () => f(1, 2) * 10 + f(1)`, []],
    ['a factory forwarding undefined to the initializer', `class V { constructor(x = 3, y = x * 2) { this.x = x; this.y = y } }\nexport const value = () => { const a = new V(), b = new V(1); return a.x + a.y * 10 + b.x * 100 + b.y * 1000 }`, []],
    ['a specialized variant keeps the default that reassigns', `const f = (a, b = (a = new Int8Array(9))) => { let s = 0; for (let i = 0; i < a.length; i++) s += 1; return s }\nexport const value = (n) => f(new Int8Array(3)) + f(new Int8Array(3), 0) * 100 + n`, [0]],
  ])
  const w = compile(`class V { constructor() { this.x = 1; this.y = 2 } toArray(array = [], offset = 0) { array[offset] = this.x; array[offset + 1] = this.y; return array } }\nexport const value = () => { const a = new Float32Array(4); new V().toArray(a, 2); return a[2] * 10 + a[3] }`, { wat: true, optimize: 'speed' })
  is((w.match(/__arr_set_idx_ptr/g) || []).length, 0, 'a typed array every caller passes is stored as a typed array')
})

// A class factory takes its initializer's defaults (jzify/classes.js
// lowerStruct): an argument `new C()` or `new this.constructor()` leaves out
// arrives as the default's value, never as an undefined the initializer's own
// default would replace in a kind that keeps it.
test('param defaults: a constructor argument left out arrives as the default, not as undefined', () => {
  const src = `class V { constructor(x = 0) { this.x = x } }
    class B { constructor(min = new V(3), max = new V(4)) { this.min = min; this.max = max } clone() { return new this.constructor() } sum() { return this.min.x + this.max.x } }
    export const value = () => { const c = new B().clone(); return c.sum() * 10 + new B(new V(1)).sum() }`
  agree([['left out', src, []]])
  const w = compile(src, { wat: true, optimize: 2 })
  is((w.match(/__throw_property_nullish/g) || []).length, 0, 'the fields are read as objects, never tested for a nullish value')
})

// A parameter no call passes an argument for is undefined itself, forwarded
// or not (a class factory hands its own to the initializer, a wrapper its
// caller's): `x !== undefined` decides false and `x === undefined` true, so
// the arm it guards is never walked (summary `decided`, `argBound`). three's
// `Matrix4(n11, …)` constructor forwards to `set` only when given values.
test('param defaults: a parameter no call passes decides its undefined test', () => {
  agree([
    ['a constructor forwarding to set', `class M { constructor(n11, n12) { this.e = [1, 0]; if (n11 !== undefined) this.set(n11, n12) } set(a, b) { const te = this.e; te[0] = a; te[1] = b; return this } }
      export const value = () => { const m = new M(); m.set(3, 4); return m.e[0] + m.e[1] * 10 + new M().e[0] * 100 }`, []],
    ['a wrapper forwarding', `const f = (a, b) => b !== undefined ? b : -1\nconst g = (a, b) => f(a, b)\nexport const value = () => g(1)`, []],
    ['a wrapper forwarding null', `const f = (a, b) => b !== undefined ? b : -1\nconst g = (a, b) => f(a, b)\nexport const value = () => g(1, null) === null ? 5 : 6`, []],
    ['passed by one caller', `const f = (a, b) => b !== undefined ? b : -1\nconst g = (a, b) => f(a, b)\nexport const value = () => g(1) * 10 + g(1, 2)`, []],
    ['the undefined literal forwarded', `const f = (a, b) => b === undefined ? 1 : 2\nexport const value = () => f(1, undefined)`, []],
    ['never passed, against null', `const f = (a, b) => (b === null ? 1 : 2) + (b == null ? 10 : 20)\nexport const value = () => f(1)`, []],
    ['the dead arm reads a member', `const f = (a, b) => { if (b !== undefined) return b.length; return a }\nexport const value = () => f(7)`, []],
  ])
  const w = compile(`class M { constructor(n11, n12) { this.e = [1, 0]; if (n11 !== undefined) this.set(n11, n12) } set(a, b) { const te = this.e; te[0] = a; te[1] = b; return this } }
    export const value = () => { const m = new M(); m.set(3, 4); return m.e[0] + m.e[1] * 10 }`, { wat: true, optimize: 2 })
  is((w.match(/__to_num/g) || []).length, 0, 'the elements hold numbers alone: the guarded set never runs with the constructor\'s missing parameters')
})

// A default no call lets run is no default to the inliner either
// (plan/inline.js): three's `fromArray(array, offset = 0)` and
// `toArray(array = [], offset = 0)`, given both arguments by every caller,
// splice into the loop that calls them per element.
test('param defaults: a call that leaves an argument out splices with the default bound, one that may pass undefined with the default tested in place', () => {
  const src = `class V { constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z }
      set(x, y, z) { this.x = x; this.y = y; this.z = z; return this }
      fromArray(a, o = 0) { this.x = a[o]; this.y = a[o + 1]; this.z = a[o + 2]; return this }
      dot(v) { return this.x * v.x + this.y * v.y + this.z * v.z } }
    export const value = (n) => { const p = new Float32Array(n * 3); for (let i = 0; i < p.length; i++) p[i] = i * 0.5
      const a = new V(), b = new V(); let s = 0
      for (let i = 0; i < n; i++) { a.fromArray(p, i * 3); b.set(a.z, a.x, a.y); const t = new V(1, 2, i > 2 ? undefined : 3); s += a.dot(b) + t.z }
      return s }`
  agree([['defaults bound at the site', src, [5]],
    ['a default reading an earlier parameter, left out', `const f = (a, b = a * 2, c = b + 1) => a + b + c\nexport const value = () => f(1) + f(1, 5) * 100 + f(1, 5, 0) * 10000`, []],
    ['more arguments than parameters keep the call', `const f = (a, b = 1) => a + b\nexport const value = () => f(1, 2, 3)`, []]])
  if (belowOpt(2)) return
  const w = compile(src, { wat: true, optimize: 2 })
  const run = funcWat(w, 'value')
  is((run.match(/f64\.store/g) || []).length, 0, 'a and b are locals: their factories spliced with x, y, z bound to 0, and nothing of them escapes')
  is(/call \$[^\s)]*V[^\s)]*\s/.test(run), false, 'the site passing a value that may be undefined for a defaulted parameter splices too, its default a test at the site')
})

test('param defaults: a function whose defaults never run inlines', () => {
  const src = `class V { constructor() { this.x = 0; this.y = 0 } fromArray(a, o = 0) { this.x = a[o]; this.y = a[o + 1]; return this } toArray(a = [], o = 0) { a[o] = this.x; a[o + 1] = this.y; return a } }
    export const value = (n) => { const a = new Float32Array(n * 2), b = new Float32Array(n * 2), v = new V(); for (let i = 0; i < n; i++) v.fromArray(a, i * 2).toArray(b, i * 2); let s = 0; for (let i = 0; i < b.length; i++) s += b[i]; return s }`
  agree([['every call passes both', src, [4]]])
  if (belowOpt(2)) return
  const w = compile(src, { wat: true, optimize: 2 })
  is((w.match(/call \$[^\s)]*(fromArray|toArray)/g) || []).length, 0, 'no call to either remains: both are spliced into the loop')
})

test('param defaults: an argument forwarded into a defaulted parameter arrives as undefined', () => agree([
  // the host's ToNumber made undefined NaN at a numeric export boundary, and the callee's default never ran
  ['forwarded', `function g (q = 1) { return q * 2 }\nexport const value = (q) => g(q)`, [undefined]],
  ['forwarded, given', `function g (q = 1) { return q * 2 }\nexport const value = (q) => g(q)`, [4]],
  ['in a loop', `function g (w, q = 1) { return w / (2 * q) }\nexport const value = (q) => { let s = 0; for (let i = 0; i < 3; i++) { let k = g(0.5 + i, q); s += k } return s }`, [undefined]],
  ['closure', `export const value = (q) => { const g = (x = 5) => x * 2; return g(q) + g(q + 1) }`, [undefined]],
]))

test('param defaults: a Math constant is a number to the summary: a default of one converts nothing', () => {
  const src = `function h (d, q = Math.PI) { let s = 0; for (let i = 0; i < d.length; i++) { s += d[i] / q; d[i] = s * q } return s }
    const a = new Float64Array(8).fill(1), b = new Float64Array(8).fill(2)
    export let f = () => h(a) + h(b, 2) + h(a, undefined)`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `f() at ${optimize}`)
  if (belowOpt(2)) return
  ok(!/__to_num/.test(wat(src, { optimize: 2 })), 'no conversion of the defaulted parameter')
})

// A closure a default makes is called in the body as one the body makes: the
// loop passes that ask what a closure names or assigns read the whole frame
// (compile/loop-model.js closureCensus).
const DEFAULT_CLOSURE_LOOPS = [
  ['a flag a default closure flips', `export const value = (n, flag = 0, flip = () => { flag = !flag }) => { let s = 0; for (let i = 0; i < n; i++) { if (flag) s += 1; else s += 100; flip() } return s }`, [[4], [5], [0]]],
  ['a default closure a callee calls', `const call = (g) => g()
export const value = (n, flag = 0, flip = () => { flag = !flag }) => { let s = 0; for (let i = 0; i < n; i++) { if (flag) s += 1; else s += 100; call(flip) } return s }`, [[4], [5]]],
  // (a function with a destructuring parameter has every default taken into its body by
  // prepare, `defaults` null: this closure is the body's, and the pin holds that shape, not
  // the frame census; it answers as Node with closureCensus given the body alone)
  ['a closure in a destructuring default', `export const value = (n, { flag = 0, flip = () => { flag = !flag } } = {}) => { let s = 0; for (let i = 0; i < n; i++) { if (flag) s += 1; else s += 100; flip() } return s }`, [[4], [5]]],
  ['a counter a default closure steps', `export const value = (n, i, skip = () => { i += 2 }) => { let s = 0; for (i = 0; i < n; i++) { s += i; skip() } return s }`, [[6], [7], [0]]],
  ['a counter a closure\'s default steps', `export const value = (n) => { const run = (m, i, skip = () => { i += 2 }) => { let s = 0; for (i = 0; i < m; i++) { s += i; skip() } return s }; return run(n) * 100 + run(n + 1) }`, [[6], [2]]],
  ['a cursor a default closure moves', `const A = new Float64Array(64).map((_, k) => k)
const walk = (a, n, ix = 0, jump = () => { ix += 10 }) => { let s = 0; for (let i = 0; i < n; i++) { ix += 1; s += a[ix]; if (i === 1) jump() } return s }
export const value = (n) => walk(A, n)`, [[5], [1]]],
  ['a walk whose cursor a default closure moves', `const A = new Float64Array(64).map((_, k) => k)
const unit = (a, x, e, jump = () => { x = e + 5 }) => { let s = 0; while (x !== e) { if (x > 40) break; s += a[x]; x++; if (x === 2) jump() } return s }
export const value = (x) => unit(A, x | 0, 10)`, [[0], [3]]],
]

test('param defaults: a loop pass reads the closures a default makes', () => {
  for (const [name, src, inputs] of DEFAULT_CLOSURE_LOOPS) for (const optimize of levels(false, true, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports.value, ref = oracle(src).value
    for (const args of inputs) is(got(...args), ref(...args), `${name}, value(${args}) at ${optimize}`)
  }
})

test('param defaults: a name a default closure rebinds splits no loop by its kind', () => {
  if (belowOpt(2)) return
  // (sourceInline off keeps `sum` a function of its own, the default its own)
  const src = `const sum = (a, n, swap = () => { a = new Int32Array([1, 2, 3, 4]) }) => { let s = 0; for (let i = 0; i < n; i++) { s += a[i]; if (i === 1) swap() } return s }
export const value = (n) => sum(new Float64Array([10, 20, 30, 40]), n) + sum([5, 6, 7, 8], n) * 1000`
  const loops = (optimize) => (wat(src, { optimize }).match(/\(loop\b/g) || []).length
  const alone = { level: 2, sourceInline: false }
  is(loops(alone), loops({ ...alone, splitLoopKinds: false }), 'no copy of the loop where `a` holds the Float64Array')
})

test('param defaults: a name an equality guards keeps its reads where a closure of the frame assigns it', () => {
  // (counted-loops.js guardConstants: inside `if (x === 3)` a name the arm never writes was the
  // literal, though a call in the arm runs a closure that writes it: a default's closure, which
  // the inliner never splices, and a body's where nothing inlines)
  const cases = [
    ['a default closure', `export const value = (x, bump = () => { x = 5 }) => { let s = 0; if (x === 3) { s += x; bump(); s += x } return s }`],
    ['a body closure', `export const value = (x) => { const bump = () => { x = 5 }; let s = 0; if (x === 3) { s += x; bump(); s += x } return s }`],
  ]
  for (const [name, src] of cases) for (const optimize of levels(false, 1, true, 'size', 'speed', { level: 2, sourceInline: false })) {
    const got = jz(src, { optimize }).exports.value, ref = oracle(src).value
    for (const x of [3, 4]) is(got(x), ref(x), `${name}, value(${x}) at ${JSON.stringify(optimize)}`)
  }
})

test('param defaults: a scan split keeps a bound or a receiver a closure of the frame assigns', () => {
  // (plan/loops.js splitCharScanLoops ran the main steps to min(n, s.length) taken once, though a
  // call in the loop runs a closure that moves `n` or rebinds `s`)
  const cases = [
    ['a bound a default closure cuts', `export const value = (s, n, cut = () => { n = 2 }) => { let t = 0; for (let i = 0; i < n; i++) { t += s.charCodeAt(i); if (i === 0) cut() } return t }`],
    ['a bound a body closure cuts', `export const value = (s, n) => { const cut = () => { n = 2 }; let t = 0; for (let i = 0; i < n; i++) { t += s.charCodeAt(i); if (i === 0) cut() } return t }`],
    ['a receiver a default closure rebinds', `export const value = (s, n, swap = () => { s = 'zz' }) => { let t = 0; for (let i = 0; i < n; i++) { t += s.charCodeAt(i) | 0; if (i === 0) swap() } return t }`],
  ]
  for (const [name, src] of cases) for (const optimize of levels(false, true, 'size', 'speed', { level: 2, sourceInline: false })) {
    const got = jz(src, { optimize }).exports.value, ref = oracle(src).value
    for (const args of [['abcdef', 6], ['abc', 6], ['abcdef', 1]]) is(got(...args), ref(...args), `${name}, value(${args}) at ${JSON.stringify(optimize)}`)
  }
})

// A module binding holds a word only where every write of it is one (plan/scope.js
// inferModuleIntGlobals over type/interval-proof.js bindingFlows). A write in a
// function's parameter default is a write of its frame, and one in a closure's
// default runs with the closure's call: neither is in a body.
test('param defaults: a module binding a default writes a fraction into keeps its Number', () => {
  const programs = {
    'a default assigns a half': `let g = 1\nexport const f = (x, y = (g = 2.5)) => g + y + x`,
    'a default assigns NaN': `let g = 1\nexport const f = (x, y = (g = NaN)) => g`,
    'a default adds a half': `let g = 1\nexport const f = (x, y = (g += 0.5)) => g * 10 + x`,
    'a default divides': `let g = 7\nexport const f = (x, y = (g /= 2)) => g + x`,
    'a default increments past a word': `let g = 2147483647\nexport const f = (x, y = g++) => g + x`,
    'a default closure writes NaN': `let g = 1\nexport const f = (x, bump = () => { g = NaN }) => { bump(); return g }`,
    'a default closure writes a half': `let g = 1\nexport const f = (x, bump = () => { g = 1.5 }) => { bump(); return g + x }`,
    'a default closure of another function': `let g = 1\nconst set = (v, w = () => { g = v / 3 }) => w()\nexport const f = (x) => { set(x); return g }`,
    'a default of an inner function': `let g = 4\nexport const f = (x) => { const h = (a, b = (g = a / 8)) => b; h(x); return g }`,
    'a default of a method': `let g = 4\nclass K { m(a, b = (g = a + 0.25)) { return b } }\nexport const f = (x) => { new K().m(x); return g }`,
    // (a binding every write of which is a word stays one)
    'a default assigns an integer': `let g = 1\nexport const f = (x, y = (g = 5)) => g + y + x`,
  }
  for (const [name, src] of Object.entries(programs)) {
    const want = oracle(src)
    const wants = [want.f(1), want.f(2)].map(String)
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
      const e = jz(src, { optimize }).exports
      is([e.f(1), e.f(2)].map(String), wants, `${name} @${optimize}`)
    }
  }
})

// What a test in a default holds (an optional link's base, a logical assignment's place: prepare/conditionals.js) is
// held in a local of the function's own frame, as a name its body declares is.
test('param defaults: a default holds what it tests in the frame it runs in', () => {
  const programs = {
    'a method past a member': [`const o = { p: { at: (k) => k + 1 } }; const f = (a, v = o.p?.at(a)) => v ?? -1
      export let g = (a) => f(a) * 10 + f(a, 7)`, [['g', 3]]],
    'a call for a base': [`let c = 0; const mk = (k) => { c++; return k ? { q: k } : null }; const f = (a, v = mk(a)?.q) => v ?? -1
      export let g = (a) => f(a) * 10 + c`, [['g', 3], ['g', 0]]],
    'a member another call moves': [`const c = { s: null, k: { c: 5 } }; const f = (a, v = c.s?.at(c.k.c)) => v === undefined ? -1 : v + a
      export let set = (n) => { c.s = n ? { at: (x) => x * 2 } : null; return 0 }; export let g = (a) => f(a)`, [['g', 1], ['set', 1], ['g', 1], ['set', 0], ['g', 2]]],
    'a value made once': [`let m = null; const f = (a, v = (m ??= { n: 0 }).n) => { m.n++; return v + a }; export let g = (a) => f(a)`, [['g', 1], ['g', 1], ['g', 5]]],
    'an exported function': [`const c = { s: { at: (x) => x * 2 } }; export let g = (a, v = c.s?.at(a)) => v`, [['g', 4], ['g', 4, 9]]],
    'a closure': [`const c = { s: { at: (x) => x * 2 } }; export let g = (a) => { const f = (b, v = c.s?.at(b)) => v + a; return f(3) + f(1, 2) }`, [['g', 4]]],
    'a default that reads another': [`const c = { s: { at: (x) => x * 2 } }; const f = (b, v = c.s?.at(b), w = c.s?.at(v)) => v * 100 + w; export let g = (a) => f(a) + f(a, 1)`, [['g', 4]]],
    'a method of a class': [`class A { constructor() { this.o = null } set(n) { this.o = n ? { q: n } : null; return 0 } get(d = this.o?.q) { return d ?? -1 } }
      const a = new A(); export let set = (n) => a.set(n); export let g = () => a.get()`, [['g'], ['set', 3], ['g']]],
    'a pattern': [`const o = { p: null }; const f = ({ x = o.p?.q, y } = {}) => (x ?? -1) + (y ?? 10); export let g = (n) => { o.p = n ? { q: n } : null; return f() + f({ y: 1 }) }`, [['g', 0], ['g', 5]]],
  }
  for (const [name, [src, calls]] of Object.entries(programs)) for (const optimize of levels(0, 2, 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    is(calls.map(([f, ...a]) => String(got[f](...a))), calls.map(([f, ...a]) => String(want[f](...a))), `${name} at ${optimize}`)
  }
})

// A parameter every call leaves out is undefined itself, equal to undefined and unequal to null (Matrix4's constructor,
// test/kind-tests.js), only where no default fills it and no statement gives it a value: `parent = null` is null in
// every call, and a test of it was decided as undefined's.
test('param defaults: a parameter no call passes holds its default, or what the body gives it', () => {
  const reads = (a) => `[${a} === null ? 1 : 0, null !== ${a} ? 1 : 0, ${a} === undefined ? 1 : 0, ${a} == null ? 1 : 0, typeof ${a}, ${a} ?? k]`
  const programs = {
    'a default of null': `const g = (k, a = null) => ${reads('a')}\nexport let value = (k) => g(k)`,
    'undefined handed to it': `const g = (a = null, k) => ${reads('a')}\nexport let value = (k) => g(undefined, k)`,
    'a default of undefined': `const g = (k, a = undefined) => ${reads('a')}\nexport let value = (k) => g(k)`,
    'the default of a name': `const NONE = null\nfunction g(k, a = NONE) { return ${reads('a')} }\nexport let value = (k) => g(k)`,
    'the default of a call': `const none = () => null\nfunction g(k, a = none()) { return ${reads('a')} }\nexport let value = (k) => g(k)`,
    'the default of a parameter': `function g(k, b, a = b) { return ${reads('a')} }\nexport let value = (k) => g(k, null)`,
    'handed on': `const h = (k, a) => ${reads('a')}\nconst g = (k, a = null) => h(k, a)\nexport let value = (k) => g(k)`,
    'written, then handed on': `const h = (k, a) => ${reads('a')}\nfunction g(k, a) { if (k > 2) a = null; return h(k, a) }\nexport let value = (k) => g(k)`,
    'written in a branch': `function g(k, a) { if (k > 2) a = null; return ${reads('a')} }\nexport let value = (k) => g(k)`,
    'written by a closure': `function g(k, a) { const s = () => { a = null }; s(); return ${reads('a')} }\nexport let value = (k) => g(k)`,
    'given where it is missing': `function g(k, a) { a ??= null; return ${reads('a')} }\nexport let value = (k) => g(k)`,
    'written in a loop': `function g(k, a) { let c = 0; for (let i = 0; i < 3; i++) { if (a === undefined) c++; a = null } return [c, k] }\nexport let value = (k) => g(k)`,
    'of a closure': `export let value = (k) => { const g = (k, a = null) => ${reads('a')}; return [g(k), g(k + 1)] }`,
    'of a method': `class C { g(k, a = null) { return ${reads('a')} } }\nconst o = new C()\nexport let value = (k) => o.g(k)`,
    'of a constructor': `class C { constructor(k, a = null) { this.r = ${reads('a')} } }\nexport let value = (k) => new C(k).r`,
    'left out and written nowhere': `function g(k, a) { return ${reads('a')} }\nexport let value = (k) => g(k)`,
  }
  for (const [name, src] of Object.entries(programs)) for (const optimize of levels(0, 2, 3)) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    is([1, 3].map(k => JSON.stringify(got.value(k))), [1, 3].map(k => JSON.stringify(want.value(k))), `${name} at ${optimize}`)
  }
})
