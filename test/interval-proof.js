// Range-proof regressions for guarded typed-array indices. The kernel is the
// generic shape: an otherwise-unbounded machine-i32 coordinate is bounded by
// conjuncts, the boolean is stored in a const, and a later branch reuses it.
import test from 'tst'
import parseWat from 'watr/parse'
import { is, ok } from 'tst/assert.js'
import { onKernel, belowOpt, levels, ownedLevels } from './_matrix.js'
import { funcWat, oracle, jz, compile } from './util.js'
import { population } from './_population.js'
import { scanIntervalIdx } from '../src/type/interval-proof.js'
import { scanBoundedArrIdx, redeclaresName, collectRedeclared } from '../src/type/canonical-bounds.js'
import { typedIdxProven } from '../src/type/loop-versioning.js'
import { ctx } from '../src/ctx.js'
import { createActiveFunction } from '../src/compile/active-function.js'
import { NUMBER, NULLISH, ABSENT, STRING, BOOL, ANY, K, kind, join } from '../src/summary/kind.js'
import { nrSpan, nrWord } from '../src/summary/num-range.js'

// A lifetime's integer hull, as a range publishes it (body-facts.js): never -0; undefined where no walk reached it.
const hullOf = (v) => v === undefined ? v : v?.nz ? nrSpan(v) : null
// (each call argument's word hull, as the narrowing reads the walk's values: narrow/summaries.js)
const wordArgs = (m, call) => m.get(call)?.map(v => nrWord(v) ? [v.lo, v.hi] : null)

test('interval proof: the names a tree declares, collected, are those it is asked of one at a time', () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  for (const [tree, expected] of [
    [[';', ['let', 'a', ['=', 'b', 1]], ['=', 'c', 2]], ['a', 'b']],
    [['for', ['let', ['=', 'a', 0]], ['<', 'a', 'b'], ['++', 'a'], ['{}', [';', ['const', ['=', 'c', ['[]', 'd', 'a']]]]]], ['a', 'c']],
    [['let', ['=', 'a', ['()', ['=>', 'b', ['{}', [';', ['let', ['=', 'c', 1]]]]], 'd']]], ['a']],   // (a closure's own are not the tree's)
    [['=>', 'a', ['{}', [';', ['let', 'b']]]], []],
    [['let', ['=', ['[]', 'a', 'b'], 'c']], []],
    ['a', []],
    [null, []],
  ]) {
    const all = collectRedeclared(tree, new Set())
    is([...all].sort(), expected)
    for (const name of names) is(redeclaresName(tree, name), all.has(name), `${JSON.stringify(tree)} ${name}`)
  }
})

test('interval proof: signed recurrence budgets use whole-loop operands and every prefix', () => {
  const prior = ctx.func
  try { for (const [label, initial, step, advance, bound, expected] of [
    ['signed elements', 0, ['+=','sum',['[]','src','cursor']], ['=','cursor',['&',['+','cursor',1],3]], 4, [-4,4]],
    ['missing element', 0, ['+=','sum',['[]','src','cursor']], ['++','cursor'], 8, null],
    ['changing step', 0, ['+=','sum','cursor'], ['*=','cursor',2], 4, null],
    ['effectful step', 0, ['+=','sum',['postfix',['++','cursor']]], [';'], 4, null],
    ['prefix overflow', 1, [';', ['+=','sum',2147483647],['-=','sum',2147483647]], [';'], 4, [1,2147483648]],
    ['negative zero', [null,-0], ['+=','sum',0], [';'], 4, null],
    ['absent entry', null, ['+=','sum',1], [';'], 4, null],
    ['zero work', 3, ['+=','sum',['[]','src','cursor']], ['++','cursor'], 0, [3,3]],
  ]) {
    const after=['()', 'take', 'sum'], bindings=new Map([['sum',undefined]]), calls=new Map([[after,undefined]])
    const body=[';', ['let', initial==null?'sum':['=','sum',initial],['=','cursor',label==='changing step'?1:0],['=','iv',0]],
      ['while',['<','iv',bound],[';',step,advance,['++','iv']]],after]
    ctx.func=createActiveFunction({body})
    ctx.func.typedElem=new Map([['src','new.Int32Array']])
    ctx.func.localReps=new Map([['src',{arrayElemRange:[-1,1]}]])
    scanIntervalIdx(body, name=>name==='src'?4:null, { calls, bindings })
    is(hullOf(bindings.get('sum')),expected,label)
  } } finally {ctx.func=prior}
})

test('interval proof: signed recurrence operands include transient counters and require dominance', () => {
  const prior = ctx.func
  // (a step past the bound at once runs one round, whose sum holds the counter past the word)
  try { for (const [label, statements, sum = null] of [
    ['increment before operand', [['+=','iv',2147483647],['+=','sum','iv']], [1, 2147483651]],
    ['conditional initializer', [['if','flag',['let',['=','delta',1]]],['+=','sum','delta'],['++','iv']]],
    ['read before initializer', [['+=','sum','delta'],['let',['=','delta',1]],['++','iv']]],
  ]) {
    const after=['()', 'take', 'sum'], bindings=new Map([['sum',undefined]]), calls=new Map([[after,undefined]])
    const body=[';', ['let',['=','sum',1],['=','iv',0],['=','cursor',3]],
      ['while',['<','iv',4],[';',...statements]],after]
    ctx.func=createActiveFunction({body})
    scanIntervalIdx(body, ()=>null, { calls, bindings })
    is(hullOf(bindings.get('sum')),sum,label)
  } } finally {ctx.func=prior}
  // The transient past the word is a number the walk follows: the reset takes
  // every one of them, and the sum never moves from 1.
  const after=['()', 'take', 'sum'], bindings=new Map([['sum',undefined]]), calls=new Map([[after,undefined]])
  const body=[';', ['let',['=','sum',1],['=','iv',0],['=','cursor',3]],
    ['while',['<','iv',4],[';',['+=','cursor',2147483647],['if',['>=','cursor',4],['=','cursor',0]],['+=','sum','cursor'],['++','iv']]],after]
  try { ctx.func=createActiveFunction({body}); scanIntervalIdx(body, ()=>null, { calls, bindings }) } finally { ctx.func=prior }
  is(hullOf(bindings.get('sum')),[1,1],'paired ring transient')
})

test('interval proof: module element hulls retain a bounded signed accumulator', () => {
  const src=`let DX=new Int32Array([1,0,-1,0]);export function f(){
    let ax=0,dir=0,i=0;while(i<1000){ax+=DX[dir];dir=(dir+1)&3;i++}return ax}`
  for(const optimize of levels(0,1,2,3,'size')){
    const f=jz(src,{optimize}).exports.f
    for(let i=0;i<3;i++)is(f(),0,`signed module accumulation O${optimize}`)
  }
  if(onKernel() || belowOpt(2))return
  const wat=funcWat(compile(src,{wat:true}), 'f')
  ok(!/f64\.add/.test(wat) && /\(local \$ax i32\)/.test(wat),'closed element hull and trip budget keep signed accumulation in i32')
})

test('interval proof: module element hulls include later writers and reject exposed storage', () => {
  const walk=`export function f(){let s=0,j=0,i=0;while(i<8){s+=DX[j];j=(j+1)&3;i++}return s}`
  const writers=[
    `export function set(k){DX[0]=k}`,
    `export function set(k){DX[0]=2147483647}`,
    `export function set(k){let alias=DX;alias[0]=k}`,
    `export function set(k){new Int32Array(DX.buffer)[0]=k}`,
    `export function set(k){DX=new Int32Array([k,0,-1,0])}`,
    `export function set(k,update=()=>{DX[0]=k}){update()}`,
    `function write(a,k){a[0]=k}export function set(k){write(DX,k)}`,
  ]
  for(const optimize of levels(0,1,2,3,'size'))for(let i=0;i<writers.length;i++){
    const src=`let DX=new Int32Array([1,0,-1,0]);${walk}${writers[i]}`
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const n of [1,1,2147483647,-2147483648,0,1]){
      got.set(n);want.set(n)
      is(got.f(),want.f(),`module writer ${i} O${optimize}, ${n}`)
    }
  }
})

test('interval proof: module element hulls reject public views and module aliases', () => {
  const walk=`export function f(){let s=0,j=0,i=0;while(i<8){s+=DX[j];j=(j+1)&3;i++}return s}`
  for(const optimize of levels(0,1,2,3,'size'))for(const exported of [
    'export const DX=new Int32Array([1,0,-1,0]);',
    'const DX=new Int32Array([1,0,-1,0]);export {DX as table};',
    'const DX=new Int32Array([1,0,-1,0]);export function table(){return DX}',
  ]){
    const src=exported+walk, got=jz(src,{optimize}), want=oracle(src)
    // (an exported binding reads as its value, a view of the module's memory)
    const key=want.DX?'DX':'table', read=()=>typeof got.exports[key]==='function'?got.exports[key]():got.exports[key]
    for(const n of [1,1,2147483647,-2147483648,0,1]){
      read()[0]=n
      ;(typeof want[key]==='function'?want[key]():want[key])[0]=n
      is(got.exports.f(),want.f(),`public module array O${optimize}, ${key}, ${n}`)
    }
  }
  for(const optimize of levels(0,1,2,3,'size')){
    const src=`const DX=new Int32Array([1,0,-1,0]);const alias=DX;${walk}
      export function set(n){alias[0]=n}
      export function shadow(n){const DX=new Int32Array([n,0,-1,0]);let s=0,j=0,i=0;while(i<8){s+=DX[j];j=(j+1)&3;i++}return s}
      function helper(DX){let s=0,j=0,i=0;while(i<8){s+=DX[j];j=(j+1)&3;i++}return s}
      export function parameter(n){return helper(new Int32Array([n,0,-1,0]))}`
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const n of [1,1,2147483647,-2147483648,0,1]){
      got.set(n);want.set(n)
      for(const name of ['f','shadow','parameter'])is(got[name](n),want[name](n),`module aliases/shadow O${optimize}, ${name}, ${n}`)
    }
  }
})

test('interval proof: signed recurrence budgets preserve unknown and wide initial values', () => {
  const src=`let DX=new Int32Array([1,0,-1,0]);export function f(seed,n){
    let s=seed,j=0,i=0;while(i<n){s+=DX[j];j=(j+1)&3;i++}return[s,1/s]}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports.f,want=oracle(src).f
    for(const n of [0,1,2,4,8])for(const seed of [0,-0,2147483647,-2147483648,9007199254740992,Infinity,NaN])
      is(got(seed,n),want(seed,n),`wide recurrence O${optimize}, ${seed}, ${n}`)
  }
})

// A loop with no consumer of its own that writes a name declared before it hands
// the value to what follows: the index a scan keeps reaches the call after it.
test('interval proof: the index a scan keeps reaches the call after the loop', () => {
  const prior = ctx.func
  try { for (const [label, keep, expected] of [
    ['kept counter', ['=', 'best', 'j'], [1, 100]],
    ['kept offset', ['=', 'best', ['+', 'j', 5]], [1, 105]],
    ['kept past a bit field', ['=', 'best', ['+', 'j', 1000]], [1, 1100]],
    ['kept in both arms', ['if', ['<', 'w', 0], ['=', 'best', 'j'], ['=', 'best', ['-', 'j', 3]]], [-2, 100]],
    // (a step under a test, at most once a trip: no more than the trips)
    ['a step', ['++', 'best'], [1, 101]],
    // (a sum of the counter, at most once a trip: the trips times the counter's most)
    ['its own value', ['=', 'best', ['+', 'best', 'j']], [1, 9901]],
  ]) {
    const call = ['()', 'take', ['+', 'best', 1]], calls = new Map([[call, undefined]])
    const body = [';', ['let', ['=', 'best', 0]],
      ['for', ['let', ['=', 'j', 0]], ['<', 'j', 100], ['++', 'j'], ['if', ['>', 'v', 0], keep]], call]
    ctx.func = createActiveFunction({ body })
    scanIntervalIdx(body, () => null, { calls })
    is(wordArgs(calls, call)?.[0] ?? null, expected, label)
    // (a counter the loop steps itself: the discovery pass leaves the name where it entered)
    if (expected?.[0] > -3 && expected[1] <= 105) {
      const call2 = ['()', 'take', ['+', 'best', 1]], calls2 = new Map([[call2, undefined]])
      const body2 = [';', ['let', ['=', 'best', 0], ['=', 'j', 0]],
        ['while', ['<', 'j', 100], [';', ['if', ['>', 'v', 0], keep], ['++', 'j']]], call2]
      ctx.func = createActiveFunction({ body: body2 })
      scanIntervalIdx(body2, () => null, { calls: calls2 })
      is(wordArgs(calls2, call2)?.[0] ?? null, expected, `${label}, stepped by the body`)
    }
  } } finally { ctx.func = prior }
})

// An array's length counts its elements (a signed header word), so a bound
// computed from it (`len >> 1`, plus one) and the index a scan below it keeps
// are words: the callee's parameter receives a word.
test('interval proof: a count halved from a length and a kept index pass as words', () => {
  const src = `const take = (dst, src, from, to) => { for (let k = from; k < to; k++) dst.push(src[k * 2]); return dst.length }
export function f(n) {
  const src = []
  for (let i = 0; i < n; i++) src.push((i * 7) % 5, i)
  const s = src.length >> 1, a = []
  let best = 0
  for (let j = 0; j < s; j++) if (src[j * 2] > src[best * 2]) best = j
  take(a, src, 0, s + 1)
  take(a, src, best, best + 2)
  return a.length * 1000 + a[0] + a[a.length - 1]
}`
  if (!belowOpt(2)) for (const optimize of ownedLevels(2, 'speed'))
    ok(/\(param \$to i32\)/.test(funcWat(compile(src, { wat: true, optimize }), 'take')), `O${optimize}: the bound arrives as a word`)
  const want = oracle(src).f
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports.f
    for (const n of [0, 1, 2, 5, 9]) is(got(n), want(n), `O${optimize}, n = ${n}`)
  }
})

test('interval proof: returning branches retain only the live continuation range', () => {
  for (const exit of ['return', 'throw']) for (const branch of [2, 3]) {
    const call = ['()', 'take', ['-', 'n', 1]]
    const arms = branch === 2 ? [[exit, 0], [';']] : [[';'], [exit, 0]]
    const body = [';', ['if', [branch === 2 ? '<=' : '>', 'n', 0], ...arms], call]
    const calls = new Map([[call, undefined]]), prior = ctx.func
    ctx.func = createActiveFunction({ body })
    try { scanIntervalIdx(body, () => null, { calls, entry: new Map([['n', [-2147483648, 2147483647]]]) }) }
    finally { ctx.func = prior }
    is(wordArgs(calls, call), [[0, 2147483646]], `${exit} in arm ${branch}: the continuation requires n > 0`)
  }
})

test('interval proof: rounding identities and bounded shift counts preserve exact words', () => {
  const examples = [
    ...['ceil', 'floor', 'trunc', 'round'].map(name => [['()', 'math.' + name, 'n'], new Map([['n', [-7, 7]]]), [-7, 7]]),
    [['()', 'math.ceil', [null, -0]], null, null],
    [['()', 'math.floor', 'n'], new Map([['n', null]]), null],
    [['<<', 1, 'n'], new Map([['n', [8, 11]]]), [256, 2048]],
    [['<<', -1, 'n'], new Map([['n', [8, 11]]]), [-2048, -256]],
    // (a shift past the word wraps: any word, but a word)
    [['<<', 1, 'n'], new Map([['n', [30, 31]]]), [-2147483648, 2147483647]],
    [['<<', 1, 'n'], new Map([['n', [0, 32]]]), [-2147483648, 2147483647]],
  ]
  const prior = ctx.func
  try { for (const [arg, entry, expected] of examples) {
    const call = ['()', 'take', arg], body = [';', call], calls = new Map([[call, undefined]])
    ctx.func = createActiveFunction({ body })
    scanIntervalIdx(body, () => null, { calls, entry })
    is(wordArgs(calls, call), [expected], JSON.stringify(arg))
  } } finally { ctx.func = prior }
})

test('interval proof: zero-count signed shifts establish complete counter bounds', () => {
  const prior = ctx.func
  try { for (const op of ['|', '>>']) {
    const inside = ['()', 'take', 'i'], after = ['()', 'take', 'i']
    const body = [';', ['let', ['=', 'bound', [op, ['()', 'input', 'n'], 0]], ['=', 'i', 0]],
      ['while', ['<', 'i', 'bound'], [';', inside, ['++', 'i']]], after]
    ctx.func = createActiveFunction({ body })
    for (const n of [null, [0, 0], [3, 3], null]) {
      const calls = new Map([[inside, undefined], [after, undefined]])
      const bindings = new Map([['bound', undefined], ['i', undefined]])
      scanIntervalIdx(body, () => null, { calls, entry: new Map([['n', n]]), bindings })
      is(hullOf(bindings.get('bound')), [-2147483648, 2147483647], `${op}: an unknown call result becomes a word`)
      is(hullOf(bindings.get('i')), [0, 2147483647], `${op}: the stored counter includes its final landing`)
      is(wordArgs(calls, inside), [[0, 2147483646]], `${op}: the body excludes the bound`)
      is(wordArgs(calls, after), [[0, 2147483647]], `${op}: zero work and completed work share the exit hull`)
    }
  } } finally { ctx.func = prior }

  const src = `let calls = 0
    function input(n) { calls++; return n }
    export function f(n) {
      calls = 0; const stop = input(n) >> 0; let i = 0
      while (i < stop && i < 5) i++
      return [stop, i, calls]
    }
    export function effect(n) {
      let limit = 3; const stop = (limit = n) >> 0; let i = 0
      while (i < stop && i < 5) i++
      return [stop, limit, i]
    }`
  const host = oracle(src)
  for (const level of levels(0, 1, 2, 3, 'size')) {
    const mod = jz(src, { optimize: { level, sourceInline: false } }).exports
    for (const n of [undefined, null, -0, 0, NaN, Infinity, -Infinity, -1, 1, 3.75,
      -2147483648, 2147483647, 2147483648, 4294967300, 3, 3, 0]) {
      is(mod.f(n), host.f(n), `O${level}, ${String(n)}: convert the call once before the loop`)
      const want = host.effect(n), got = mod.effect(n)
      ok(got.every((x, i) => Object.is(x, want[i])), `O${level}, ${String(n)}: preserve the assigned value before conversion`)
    }
  }
})

test('interval proof: revisited loop syntax reads live entries and each scan owns its state', () => {
  const read=['[]','a','j'], call=['()','take','j']
  const init=['let',['=','j','seed']], cond=['<','j',['+','seed',2]]
  const loop=['for',init,cond,['++','j'],[';',read,call]]
  // One syntax node is revisited with a changed entry, just as nested
  // fixpoint passes revisit inner loops under successive outer invariants.
  const body=[';',loop,['+=','seed',4],loop]
  const previous=ctx.func, globals=ctx.scope.globalTypes
  ctx.func=createActiveFunction({body});ctx.scope.globalTypes=new Map()
  try {
    const scan=(seed, lens=()=>16, tree=body)=>{
      const out=new Set(),calls=new Map([[call,undefined]]),bindings=new Map([['j',undefined]])
      scanIntervalIdx(tree, lens, { out, calls, entry: new Map([['seed',seed]]), bindings })
      return [wordArgs(calls, call),hullOf(bindings.get('j')),out.has(read)]
    }
    const first=scan([0,0])
    is(first,[[[0,5]],[0,6],true],'both occurrences contribute their current initializer value')
    for(const seed of [[0,0],[8,8],null,[0,0]]) {
      const expected=seed ? [[[seed[0],seed[0]+5]],[seed[0],seed[0]+6],true] : [[null],null,false]
      is(scan(seed),expected,'A → A → B → unknown → A uses each call’s entry facts')
      is(first,[[[0,5]],[0,6],true],'previous output hulls remain snapshots')
    }
    is(scan([0,0],()=>4),[[[0,5]],[0,6],false],'an earlier valid occurrence cannot prove the later out-of-bounds read')
    let failed=false
    try { scan([0,0],()=>{throw Error('lens failure')}) } catch(e) { failed=e.message==='lens failure' }
    ok(failed,'the lens callback error propagates')
    is(scan([0,0]),first,'an interrupted scan leaves no reusable flow state')
    init[1][2]=['+','seed',1]
    is(scan([0,0]),[[[1,5]],[1,6],true],'a new scan reads changed initializer syntax on the same node')
    init[1][2]='seed'
    is(scan([0,0]),first,'restored syntax has its original proofs')
    is(scan([0,0],()=>16,[';']),[undefined,undefined,false],'an empty body publishes no requested proof')
  } finally {ctx.func=previous;ctx.scope.globalTypes=globals}
})

test('interval proof: pure shifted bounds keep word storage separate from their intermediates', () => {
  // (a call's hull is a word's; a binding's, the integers it takes, the landing among them)
  for (const [op, insideWant, exitWant, bindingWant] of [
    ['-', [1, 2147483645], [1, 2147483646], [1, 2147483646]],
    ['+', [1, 2147483647], null, [1, 2147483648]],
  ]) {
    const inside = ['()', 'take', 'i'], after = ['()', 'take', 'i']
    const scalar = ['()', 'take', [',', 0, ['-', ['+', 'n', 1], 1]]]
    const body = [';', ['let', ['=', 'i', 1]],
      ['while', ['<', 'i', [op, 'n', 1]], [';', inside, ['++', 'i']]], after, scalar]
    const prior = ctx.func, globals = ctx.scope.globalTypes
    ctx.func = createActiveFunction({ body })
    ctx.scope.globalTypes = new Map()
    try {
      const calls = new Map([[inside, undefined], [after, undefined], [scalar, undefined]]), bindings = new Map([['i', undefined]])
      scanIntervalIdx(body, () => null, { calls, entry: new Map([['n', [-2147483648, 2147483647]]]), bindings })
      is(wordArgs(calls, inside), [insideWant], `${op}: the body excludes the bound`)
      is(wordArgs(calls, after), [exitWant], `${op}: the final increment remains visible`)
      is(hullOf(bindings.get('i')), bindingWant, `${op}: a wide landing cannot narrow the binding`)
      // ((n + 1) - 1 of a word n is n: past the word in between, a word again)
      is(wordArgs(calls, scalar), [[0, 0], [-2147483648, 2147483647]], 'an intermediate past the word leaves the word it returns to')
    } finally { ctx.func = prior; ctx.scope.globalTypes = globals }
  }
})

test('interval proof: unknown bindings survive sparse control-flow snapshots', () => {
  const cases = [
    ['bare declaration', ['let', 'x'], null],
    ['unknown parameter', [';'], null, null],
    ['invalidated global', ['()', 'mutate'], null, [0, 0]],
    ['one-sided definition', [';', ['let', 'x'], ['if', 'flag', ['=', 'x', 1]]], null],
    ['two-sided definition', ['if', 'flag', ['=', 'x', 1], ['=', 'x', 2]], [1, 2]],
    ['unknown branch', [';', ['let', ['=', 'x', 0]], ['if', 'flag', ['=', 'x', 'unknown']]], null],
    ['zero-work definition', [';', ['let', 'x'], ['for', ['let', ['=', 'i', 0]], ['<', 'i', 0], ['++', 'i'], ['=', 'x', 1]]], null],
    ['captured write', [';', ['let', ['=', 'x', 0]], ['=>', [], ['=', 'x', 'unknown']]], null],
    ['destructured definition', ['let', ['=', ['[', 'x'], 'values']], null],
    ['exceptional write', [';', ['let', ['=', 'x', 0]], ['catch', ['=', 'x', 1], ['=', 'x', 'unknown']]], null],
  ]
  const previous = ctx.func, constants = ctx.scope.constInts, globals = ctx.scope.globalTypes
  try {
    // A rejected local constant must not expose a same-named outer constant
    // when a branch restores an unknown binding without a range-map entry.
    ctx.scope.constInts = new Map([['x', 3]])
    for (const [name, statements, expected, input] of cases) {
      const call = ['()', 'take', 'x'], read = ['[]', 'src', 'x'], body = [';', statements, call, read]
      ctx.func = createActiveFunction({ body })
      ctx.func.localReps = new Map([['x', { intConst: Infinity }]])
      ctx.scope.globalTypes = name === 'invalidated global' ? new Map([['x', 'f64']]) : globals
      const calls = new Map([[call, undefined]]), out = new Set(), bindings = new Map([['x', undefined]])
      const entry = new Map([['flag', null]])
      if (input !== undefined) entry.set('x', input)
      scanIntervalIdx(body, n => n === 'src' ? 4 : null, { out, calls, entry, bindings })
      is(wordArgs(calls, call), [expected], `${name}: scalar call hull`)
      is(out.has(read), !!expected, `${name}: unknown does not become a proven index`)
    }
  } finally { ctx.func = previous; ctx.scope.constInts = constants; ctx.scope.globalTypes = globals }
})

test('interval proof: shadowed missing indices and exception reuse match JavaScript', () => {
  const src = `const index = 0
    export function f(mode, empty) {
      const a = new Int32Array(empty ? 0 : 1); if (!empty) a[0] = 7
      let index
      if (mode === 1) index = 0
      if (mode === 2) { try { index = 0; throw 1 } catch(e) { index = undefined } }
      const reset = () => { index = undefined }
      if (mode === 3) { index = 0; reset() }
      return [a[index], index]
    }`
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize }).exports
    for (const mode of [0, 1, 1, 2, 3, 0, 1]) for (const empty of [0, 1])
      is(got.f(mode, empty), want.f(mode, empty), `O${optimize}: mode ${mode}, empty ${empty}`)
  }
})

test('interval proof: monotone counter sign bounds remainder without an i32 counter hull', () => {
  const cases = [
    ['unit', 0, ['++', 'i'], null, 6, [0, 5]],
    ['stride', 1, ['+=', 'i', 3], null, 6, [0, 5]],
    ['commuted', 0, ['=', 'i', ['+', 2, 'i']], null, 6, [0, 5]],
    ['negative zero', -0, ['++', 'i'], null, 6, null],
    ['negative start', -1, ['++', 'i'], null, 6, null],
    ['fractional step', 0, ['+=', 'i', 0.5], null, 6, null],
    ['zero divisor', 0, ['++', 'i'], null, 0, null],
    ['body write', 0, ['++', 'i'], ['=', 'i', -6], 6, null],
    ['captured write', 0, ['++', 'i'], ['=>', [], ['=', 'i', -6]], 6, null],
    ['condition write', 0, ['++', 'i'], null, 6, null, ['<', ['=', 'i', -6], 'n']],
    ['redeclaration', 0, ['++', 'i'], ['let', ['=', 'i', -6]], 6, null],
    ['later initializer write', 0, ['++', 'i'], null, 6, null, null, ['let', ['=', 'i', 0], ['=', 'j', ['=', 'i', -6]]]],
    ['later initializer negative zero', 0, ['++', 'i'], null, 6, null, null, ['let', ['=', 'i', 0], ['=', 'j', ['=', 'i', -0]]]],
  ]
  for (const [name, start, step, effect, divisor, want, condition, init] of cases) {
    const read = ['()', 'take', ['%', 'i', divisor]], counter = ['()', 'take', 'i']
    const after = ['()', 'take', ['%', 'i', divisor]]
    const loop = ['for', init ?? ['let', ['=', 'i', start]], condition ?? ['<', 'i', 'n'], step,
      [';', ...(effect ? [effect] : []), read, counter]]
    const body = [';', loop, after], calls = new Map([[read, undefined], [counter, undefined], [after, undefined]])
    const prior = ctx.func
    ctx.func = createActiveFunction({ body })
    try { scanIntervalIdx(body, () => null, { calls }) }
    finally { ctx.func = prior }
    is(wordArgs(calls, read), [want], `${name}: remainder hull`)
    if (want) {
      is(wordArgs(calls, counter), [null], 'a sign proof does not claim an i32 counter bound')
      is(wordArgs(calls, after), [null], 'the counter sign does not escape its lexical loop')
    }
  }
})

test('interval proof: assignment-valued indices retain bounds and execute mutations once', () => {
  for (const initial of [0, 0, 3, 4, -1]) {
    const first = ['[]', 'a', ['=', 'x', ['++', 'i']]], next = ['[]', 'a', 'x']
    const body = [';', ['let', ['=', 'i', initial]], first, next]
    const proven = new Set(), ranges = new Map()
    scanIntervalIdx(body, name => name === 'a' ? 4 : null, { out: proven, ranges })
    is(proven.has(first), initial >= -1 && initial < 3, `assignment result from ${initial}`)
    is(proven.has(next), initial >= -1 && initial < 3, `subsequent binding from ${initial}`)
  }
  const src = `export function f(start) {
    const a=new Int32Array([7,11,13,17]); let i=start|0,x=0;
    const first=a[x=++i],next=a[x]; return [first,next,i,x]
  }`
  const native = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const f = jz(src, { optimize }).exports.f
    for (const start of [-2, -1, 0, 2, 3, 4, 2147483647])
      is(f(start), native(start), `O${optimize}: assignment index after ${start}`)
  }
})

// A counter enters its loop with what the whole head left it: a later declaration
// can move it (`c = (i = -1)`), and the head's own effects run once.
test('interval proof: a counter starts where its whole head leaves it', () => {
  for (const src of [
    `export let f = () => { let x = new Float64Array(8); x.fill(3); let r = 9; for (let i = 0, c = (i = -1); i < x.length; i++) { r = x[i]; break } return r }`,
    `export let f = () => { let x = new Float64Array(4); x.fill(3); let r = 9; for (let i = 0, c = (i = -1); i < 4; i++) { r = x[i]; break } return r }`,
    `export let f = () => { let x = [1, 2, 3]; let r = 9; for (let i = 0, c = (i = -1); i < x.length; i++) { r = x[i]; break } return r }`,
    `export let f = () => { let x = new Float64Array(2); x.fill(5); let k = 3; for (let i = k--; i < 4; i++) {} return x[k] }`,
  ]) {
    const native = oracle(src).f()
    for (const optimize of levels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.f(), native, `O${optimize}: ${src.slice(60, 120)}`)
  }
})

test('interval proof: existing bounds do not trigger a whole-body interval scan', () => {
  if (onKernel()) return
  for (const length of [1, 4, 4, 0, 1]) {
    compile('')
    const prior = ctx.func
    const idx = ['+', 'i', 0], access = ['[]', 'dst', idx], twin = ['[]', 'dst', idx]
    const body = [';', ['for', ['let', ['=', 'i', 0]], ['<', 'i', length], ['++', 'i'], access], twin]
    ctx.func = createActiveFunction({ body })
    ctx.func.typedLen = new Map([['dst', length]])
    try {
      if (length) {
        is(typedIdxProven('dst', length - 1), true, 'the final valid constant index is proven')
        is(typedIdxProven('dst', ['&', 'x', length - 1]), true, 'a fitting mask is proven')
      }
      ctx.facts.guardProven.add(access)
      is(typedIdxProven('dst', idx, access), true, 'a guarded occurrence uses its own proof')
      ok(!ctx.facts.ipProven.has(body), 'existing proofs leave interval analysis unallocated')
      ctx.facts.guardProven.delete(access)
      is(typedIdxProven('dst', idx, access), length > 0, 'a compound loop index falls back to occurrence analysis')
      ok(ctx.facts.ipProven.has(body), 'a missing proof invokes the interval interpreter')
      is(typedIdxProven('dst', idx, twin), false, 'the out-of-bounds twin cannot borrow the occurrence proof')
      is(typedIdxProven('dst', -1), false, 'negative indices are rejected')
      is(typedIdxProven('dst', length), false, 'the final boundary is rejected, including an empty array')
      is(typedIdxProven(null, 0), false, 'an unknown receiver supplies no proof')
    } finally { ctx.func = prior }
  }
})

test('interval proof: canonical access nodes do not require structural keys', () => {
  const access = ['[]', 'dst', 'i'], captured = ['[]', 'dst', 'i']
  for (const start of [0, 0, -1]) {
    const body = ['for', ['let', ['=', 'i', start]], ['<', 'i', ['.', 'dst', 'length']], ['++', 'i'],
      [';', access, ['=>', 'x', captured]]]
    const nodes = new Set()
    scanBoundedArrIdx(body, null, null, nodes, { kindOfExpr: e => e === 'dst' ? kind(K.ARRAY) : NUMBER })
    is([...nodes], start < 0 ? [] : [access], 'only the direct read under a nonnegative induction is proven')
  }
  const nodes = new Set()
  scanBoundedArrIdx([';'], null, null, nodes)
  is(nodes.size, 0, 'an empty body supplies no proof')
})

test('interval proof: canonical bounds use their supplied function view for implicit calls', () => {
  const access = ['[]', 'dst', 'i']
  const loop = ['for', ['let', ['=', 'i', 0]], ['<', 'i', ['.', 'dst', 'length']], ['++', 'i'],
    [';', ['()', 'math.imul', [',', 'value', [null, 1]]], access]]
  for (const [value, pure] of [[NUMBER, true], [join(NUMBER, NULLISH), true], [ABSENT, true],
    [STRING, true], [BOOL, true], [ANY, false], [kind(K.OBJECT), false], [NUMBER, true]]) {
    const nodes = new Set()
    scanBoundedArrIdx(loop, null, null, nodes, { kindOfExpr: e => e === 'value' ? value : NUMBER })
    is(nodes.has(access), pure, `primitive conversion cannot resize an array, kind ${value}`)
  }
})

test('interval proof: scalar and missing-access results do not require an access-proof sink', () => {
  for (const limit of [0, 1, 4, 4, 2, 5]) for (const out of [new Set(), null]) {
    const access = ['[]', 'dst', 'i']
    const call = ['()', 'take', 'i'], store = ['=', access, ['+', 'i', 1]]
    const body = ['for', ['let', ['=', 'i', 0]], ['<', 'i', limit], ['++', 'i'], [';', call, store]]
    const calls = new Map([[call, undefined]]), stores = new Map([[store, undefined]]), misses = new Map()
    scanIntervalIdx(body, name => name === 'dst' ? 4 : null, { out, calls, stores, misses })
    // (a loop its first test ends hands nothing on: no walk reaches its body)
    is(wordArgs(calls, call), limit ? [[0, limit - 1]] : undefined, `argument hull, limit ${limit}`)
    is(stores.get(store), limit ? [1, limit] : undefined, `stored value hull, limit ${limit}`)
    if (limit > 4) is(misses.get(access), [0, limit - 1, 4], 'the boundary miss retains its complete index hull')
    else if (limit) ok(!misses.has(access), 'every executed access fits')
  }
  scanIntervalIdx([';'], () => null)
})

const GUARD = 'x >= 0 && x < 4 && y >= 0 && y < 4 && src[y * 4 + x] === 1'
const KERNEL = `
export let mark = (ax, ay) => {
  const xy = new Int32Array(2)
  const pixels = new Uint8Array(16)
  const src = pixels, dst = pixels
  xy[0] = ax; xy[1] = ay; pixels[5] = 1
  const x = xy[0], y = xy[1]
  const inside = ${GUARD}
  if (inside) dst[y * 4 + x] = 7
  return pixels[5] * 10 + pixels[10]
}`

const INLINE = KERNEL.replace(`  const inside = ${GUARD}\n  if (inside)`, `  if (${GUARD})`)
const LET_FLAG = KERNEL.replace(
  `  const inside = ${GUARD}`,
  `  let inside = ${GUARD}\n  if (ax === 123) inside = true`)
const STALE_DEP = `
export let mark = (ax, ay) => {
  const xy = new Int32Array(2)
  const pixels = new Uint8Array(16)
  const src = pixels, dst = pixels
  xy[0] = ax; xy[1] = ay; pixels[5] = 1
  let x = xy[0]
  const y = xy[1]
  const inside = ${GUARD}
  x += 16
  if (inside) dst[y * 4 + x] = 7
  return pixels[5] * 10 + pixels[10]
}`
const REPEATED_KEY = `
export let mark = (ax, ay) => {
  const xy = new Int32Array(2)
  const pixels = new Uint8Array(16)
  xy[0] = ax; xy[1] = ay; pixels[5] = 1
  const x = xy[0], y = xy[1]
  const inside = x >= 0 && x < 4 && y >= 0 && y < 4 && pixels[y * 4 + x] === 1
  if (inside) pixels[y * 4 + x] = 7
  if (ax === 123) pixels[y * 4 + x] = 9
  return pixels[5] * 10 + pixels[10]
}`
const EFFECTFUL_GUARD = `
let ticks = 0
const note = () => { ticks++; return true }
export let mark = (ax, ay) => {
  const xy = new Int32Array(2)
  const pixels = new Uint8Array(16)
  const src = pixels, dst = pixels
  xy[0] = ax; xy[1] = ay; pixels[5] = 1
  const x = xy[0], y = xy[1]
  const inside = x >= 0 && x < 4 && y >= 0 && y < 4 && note() && src[y * 4 + x] === 1
  if (inside) dst[y * 4 + x] = 7
  return ticks * 100 + pixels[5] * 10 + pixels[10]
}`
const CALL_MUTATION = `
let gx = 1
const move = () => { gx = 20 }
export let mark = () => {
  const pixels = new Uint8Array(4)
  const src = pixels, dst = pixels
  pixels[1] = 1
  const inside = gx >= 0 && gx < 4 && src[gx] === 1
  move()
  if (inside) dst[gx] = 7
  return pixels[1]
}`
const F64_COORDS = `
export let mark = (x, y) => {
  const pixels = new Uint8Array(16)
  const src = pixels, dst = pixels
  pixels[5] = 1
  const inside = ${GUARD}
  if (inside) dst[y * 4 + x] = 7
  return pixels[5] * 10 + pixels[10]
}`
const OR_GUARD = KERNEL.replace('x >= 0 && x < 4', '(x >= 0 || x < 4)')
const OVERFLOW_INDEX = KERNEL.replaceAll('y * 4 + x', 'y * 1073741824 + x')
const AFFINE_WRAP_GUARD = KERNEL.replace(
  'x >= 0 && x < 4',
  'x + 2147483647 >= 0 && x + 2147483647 < 4')

const sameOutput = (a, b) => typeof a === 'string' ? a === b
  : a.length === b.length && a.every((x, i) => x === b[i])
const assertCompileHistoryIndependent = (src, predecessors, opts, label) => {
  const cold = compile(src, opts)
  for (const prior of predecessors) {
    compile(prior, opts)
    const warm = compile(src, opts)
    ok(sameOutput(cold, warm), `${label}: matches cold output after a sibling compile`)
  }
}
const hasTypedBoundsTemp = wat => /\$[^\s)]*(?:tb[in]|ixv)\d*/.test(wat)
// Match the guard's tree, not a character window: exact f64 index validation
// can sit between the unsigned bounds test and its load or store.
const someWat = (n, test) => Array.isArray(n) && (test(n) || n.some(c => someWat(c, test)))
// A test shared by two accesses is held in a flag local (`local.tee $f (i64.lt_u …)`): an
// access under `(if (local.get $f) …)` is as checked as one under the test itself.
const isBoundsTest = n => n?.[0] === 'i32.lt_u' || n?.[0] === 'i64.lt_u'
const hasCheckedTypedAccess = wat => hasTypedBoundsTemp(wat) || parseWat(wat).some(f => {
  if (!Array.isArray(f) || f[0] !== 'func' || !/^\$(?!__)/.test(f[1])) return false
  const flags = new Set()
  someWat(f, n => { if ((n[0] === 'local.tee' || n[0] === 'local.set') && isBoundsTest(n[2])) flags.add(n[1]); return false })
  return someWat(f, n => {
    if (n[0] !== 'if') return false
    const at = n[1]?.[0] === 'result' ? 2 : 1
    const cond = n[at]
    return (isBoundsTest(cond) || cond?.[0] === 'local.get' && flags.has(cond[1])) && n[at + 1]?.[0] === 'then' &&
      someWat(n[at + 1], x => /^(?:f32|f64|i32|i64)\.(?:load|store)/.test(x[0]))
  })
})

test('interval proof: control-flow joins retain unknown and out-of-bounds paths', () => {
  for (const branch of [
    'if (c) i = n; else i = 1',
    'c ? i = n : i = 1',
    'c && (i = n)',
    'c || (i = n)',
    'while (n-- > 0) { if (c) { i = 6; break } i = 2 }',
  ]) {
    const src = `const a = new Int32Array([11, 22, 33, 44]);
      export function f(c, n) { let i = 0; ${branch}; return a[i] ?? -1 }`
    const js = oracle(src)
    for (const optimize of levels(0, 2, 3)) {
      const wasm = jz(src, { optimize }).exports
      for (const c of [0, 1, 1, 0]) for (const n of [-1, 0, 1, 3, 4, 8])
        is(wasm.f(c, n), js.f(c, n), `O${optimize}: ${branch}, c=${c}, n=${n}`)
    }
  }
})

const tableWalk = (table, edit = '', length = 4) => `
function fill(a, n) {
  const table = ${table}
  ${edit}
  for (let i = 0; i < table.length; i++) a[i] = table[i] | 0
}
function follow(a, remaining) {
  let cursor = 0, total = 0
  while (cursor < 4 && remaining > 0) {
    const value = a[cursor]
    total += value
    cursor = value
    remaining--
  }
  return total
}
export function f(n) { const a = new Int32Array(${length}); fill(a, n); return follow(a, n) }
`

const copiedTable = (ctor, edit = '', length = 8) => `
function fill(a) { for (let i = 0; i < 8; i++) a[i] = i % 5 }
function move(a, k) { const t = a[k]; a[k] = a[0]; a[0] = t; ${edit} }
function gather(a, n) { const x = +a[n & 7]; return a[x] + a[x + 1] }
export function f(n, k) {
  const a = new ${ctor}(${length})
  fill(a); move(a, k | 0)
  return gather(a, n)
}
`

test('interval proof: element copies preserve stored bounds through helpers and numeric conversion', () => {
  for (const ctor of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array']) {
    const src = copiedTable(ctor), native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      for (const k of [-1, 0, 0, 1, 7, 8, 99]) for (const n of [-1, 0, 1, 7, 8])
        is(f(n, k), native(n, k), `${ctor}/O${level}: gather ${n} after moving ${k}`)
    }
  }
  if (onKernel()) return
  const src = copiedTable('Int32Array'), optimize = { level: 'speed', sourceInline: false, watr: false }
  const inspect = compile(src, { optimize, inspect: true }).inspect
  is(inspect.functions.gather.params[0].arrayElemRange, [0, 4], 'copies retain the fill hull, including missing-read zero')
  const body = funcWat(compile(src, { optimize, wat: true }), 'gather')
  ok(body.includes('i32.load'), 'the dependent reads remain')
  ok(!body.includes('i32.lt_u'), 'both dependent reads use the preserved bounds')
})

test('interval proof: copy hulls reject named reads, replacement values and other arrays', () => {
  const edits = [
    'a.note = 99; a[0] = a["note"]',
    'let x = a[1]; x = 99; a[0] = x',
    'let x = a[1]; const modify = () => { x = 99 }; modify(); a[0] = x',
    'const b = new Int32Array([99]); a[0] = b[0]',
    'a[0] += 99',
  ]
  const sources = edits.map(edit => copiedTable('Int32Array', edit))
  sources.push(copiedTable('Int32Array', '', 0))
  for (const [ctor, values] of [['Int32Array', '[2, 3]'], ['Int32Array', '[-2147483648, 2147483647]'], ['Uint32Array', '[2147483648, 4294967295]']])
    sources.push(copiedTable(ctor).replace(`${ctor}(8)`, `${ctor}(${values})`)
      .replace('fill(a); ', '').replace('return gather(a, n)', 'return [a[0], a[1]]'))
  for (const src of sources) {
    const native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      for (const k of [-1, 0, 7, 8]) for (const n of [0, 1, 7])
        is(f(n, k), native(n, k), `O${level}: gather ${n} after moving ${k}`)
    }
  }
})

test('interval proof: immutable table bounds survive fill helpers and dependent reads', () => {
  const src = tableWalk('[1, 2, 3, 2147483647]')
  const native = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports.f
    for (const n of [0, 0, 1, 2, 3, 4, 8, 0, 4])
      is(wasm(n), native(n), `O${optimize}: ${n} dependent reads preserve the full sum`)
  }
  if (onKernel()) return
  const f = compile(src, { optimize: 2, inspect: true }).inspect.functions.follow
  const local = name => Object.entries(f.locals).find(([key]) => key.startsWith(name))[1]
  is(f.params[0].arrayElemRange, [0, 2147483647], 'the fill carries its closed stored-value hull')
  is(local('cursor').type, 'i32', 'the loop condition closes the cursor bounds')
  is(local('value').type, 'i32', 'proven-present reads retain their integer carrier')
  is(local('total').type, 'f64', 'integer payloads do not bound an accumulating result')
})

test('interval proof: table mutation, missing entries and word boundaries stay conservative', () => {
  const sources = [
    tableWalk('[]'),
    tableWalk('[1, 2, 3, 2147483647]', '', 0),
    tableWalk('[1, 2, 3, -2147483648]'),
    tableWalk('[1, 2, 3, 2147483648]'),
    tableWalk('[1, 2, 3, 4294967295]'),
    tableWalk('[1, , 3, 2147483647]'),
    tableWalk('[1, NaN, Infinity, -0]'),
    tableWalk('[1, 2, 3, 2147483647]', 'table[2] = -1'),
    tableWalk('[1, 2, 3, 2147483647]', 'const alias = table; alias[2] = -1'),
    tableWalk('[1, 2, 3, 2147483647]', 'const change = () => { table[2] = -1 }; change()'),
    tableWalk('[1, 2, 3, 2147483647]', 'table.push(-1)'),
    tableWalk('[1, 2, 3, 2147483647]', 'table[2] = 1.5'),
    tableWalk('[1, 2, 3, 2147483647]', 'let key = n & 3; delete table[key]'),
    tableWalk('[1, 2, 3, 2147483647]', 'function erase(p, key) { delete p[key] }; erase(table, n & 3)'),
    tableWalk('[1, 2, 3, 2147483647]', 'function edit(p, q = p) { q[2] = -1 }; edit(table)'),
    tableWalk('[1, 2, 3, 2147483647]', 'function edit(p, q = { p }) { q.p[2] = -1 }; edit(table)'),
    tableWalk('[1, 2, 3, 2147483647]', 'function leak(p) { throw p }; try { leak(table) } catch (p) { p[2] = -1 }'),
  ]
  for (const optimize of levels(0, 2, 3, 'size')) for (const src of sources) {
    const native = oracle(src).f, wasm = jz(src, { optimize }).exports.f
    for (const n of [0, 0, 1, 4, 8, 0, 4])
      ok(Object.is(wasm(n), native(n)), `O${optimize}, n=${n}: ${src.split('\n')[2].trim()}`)
  }
})

test('interval proof: table ranges do not survive a different compilation', () => {
  const src = tableWalk('[1, 2, 3, 2147483647]')
  const other = tableWalk('[1, 2, 3, -2147483648]')
  for (const optimize of levels(0, 2, 3, 'size'))
    assertCompileHistoryIndependent(src, [src, other, tableWalk('[]'), other], { optimize }, `O${optimize} table bounds`)
})

const relayedElements = length => `
function seed(a, n) {
  for (let i = 0; i < a.length; i++) a[i] = (i + (n & 3)) & ${Math.max(0, length - 1)}
}
function put(a, k, value) { a[k] = value }
function relay(a, b) { for (let i = 0; i < a.length; i++) put(b, i, a[i]) }
function read(a, k) { return a[a[k]] }
function checksum(a) {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum = sum * 7 + read(a, i)
  return sum
}
export function f(n) {
  const a = new Int32Array(${length}), b = new Int32Array(${length})
  seed(a, n); relay(a, b); return checksum(b)
}`

test('interval proof: element and scalar bounds cross calls and return to typed storage', () => {
  for (const length of [0, 1, 4]) {
    const src = relayedElements(length), native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      for (const n of [0, 0, 1, 3, 4, -1, 0])
        is(f(n), native(n), `O${level}: ${length} elements, offset ${n}`)
    }
  }
  if (onKernel()) return
  const src = relayedElements(4), optimize = { level: 'speed', sourceInline: false, watr: false }
  const { functions } = compile(src, { optimize, inspect: true }).inspect
  is(functions.put.params[1].range, [0, 3], 'the caller counter bounds the store index')
  is(functions.put.params[2].range, [0, 3], 'a bounded element becomes a bounded scalar parameter')
  is(functions.read.params[0].arrayElemRange, [0, 3], 'the scalar parameter bounds the destination elements')
  is(functions.read.params[1].range, [0, 3], 'the final helper receives the complete counted index hull')
  const body = funcWat(compile(src, { optimize, wat: true }), 'read')
  ok(body.includes('i32.load'), 'the dependent element reads remain live')
  ok(!body.includes('i32.lt_u'), 'both dependent reads use the bounds propagated through calls')
})

test('interval proof: callee writes join allocation ranges before proving dependent reads', () => {
  const sources = [
    `function get(a) { a[0] = 7; return a[a[0]] ?? -1 }
     export function f() { return get(new Int32Array(4)) }`,
    `function get(a) { const alias = a; alias[0] = 7; return a[a[0]] ?? -1 }
     export function f() { return get(new Int32Array(4)) }`,
    `function change(a) { a[0] = 7 }
     function get(a) { change(a); return a[a[0]] ?? -1 }
     export function f() { return get(new Int32Array(4)) }`,
    `function get(a, b = (a[0] = 7)) { return a[a[0]] ?? -1 }
     export function f() { return get(new Int32Array(4)) }`,
    `function get(a, b = a) { b[0] = 7; return a[a[0]] ?? -1 }
     export function f() { return get(new Int32Array(4)) }`,
    `function get(a, b = { a }) { b.a[0] = 7; return a[a[0]] ?? -1 }
     export function f() { return get(new Int32Array(4)) }`,
    `function get(a) { return a[a[0]] ?? -1 }
     export function f() {
       const a = new Int32Array(4), b = new Int32Array(a.buffer)
       b[0] = 7; return get(a)
     }`,
    `function get(a) { return a[a[0]] ?? -1 }
     export function f() {
       const a = new Int32Array(4), b = new Int32Array(a?.['buffer'])
       b[0] = 7; return get(a)
     }`,
    `function get(a) { const alias = a ?? new Int32Array(0); alias[0] = 7; return a[a[0]] ?? -1 }
     export function f() { return get(new Int32Array(4)) }`,
    `function get(a) { return a[a[0]] ?? -1 }
     function edit(box) { box.a[0] = 7 }
     export function f() {
       const a = new Int32Array(4), box = { a }
       edit(box); return get(a)
     }`,
    `function get(a) { return a[a[0]] ?? -1 }
     export function f() {
       const change = () => { a[0] = 7 }
       const a = new Int32Array(4)
       change(); return get(a)
     }`,
  ]
  for (const step of ['a[0]++', '++a[0]', 'a[0]--', '--a[0]'])
    sources.push(`function get(a) { a[0] = ${step.includes('++') ? 3 : 0}; ${step}; return a[a[0]] ?? -1 }
      export function f() { return get(new Int32Array(4)) }`)
  for (const [i, src] of sources.entries()) {
    const native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      is(f(), native(), `O${level}: callee write ${i}`)
      is(f(), native(), `O${level}: repeated callee write ${i}`)
    }
  }
})

test('interval proof: conditional receivers and optional calls cannot hide typed writes', () => {
  const bodies = [
    `function edit(k, ...rest) { rest[k][0] = 7 }
     export function f(n) { const a = new Int32Array(4); edit(n & 1, a, a); return get(a) }`,
    `function edit(k, a, b) { (k ? a : b)[0] = 7 }
     export function f(n) {
       const a = new Int32Array(4), b = new Int32Array(4)
       edit(n & 1, a, b); return [get(a), get(b)]
     }`,
    `export function f(n) {
       const a = new Int32Array(4), b = new Int32Array(4);
       (n & 1 ? a : b)[0] = 7; return [get(a), get(b)]
     }`,
    `function edit(a) { a[0] = 7 }
     function forward(a) { edit?.(a) }
     export function f(n) { const a = new Int32Array(4); forward(a); return get(a) }`,
    `function edit(a) { a[0] = 7 }
     export function f(n) { const a = new Int32Array(4); edit?.(a); return get(a) }`,
    `function edit(a) { a[0] = 7 }
     function forward(a, enabled) { const write = enabled ? edit : null; write?.(a) }
     export function f(n) { const a = new Int32Array(4); forward(a, n & 1); return get(a) }`,
  ]
  for (const [i, body] of bodies.entries()) {
    const src = `function get(a) { return a[a[0]] ?? -1 }\n${body}`, native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      for (const n of [0, 0, 1, 0, 1])
        is(f(n), native(n), `O${level}: hidden writer ${i}, selector ${n}`)
    }
  }
})

test('interval proof: optional calls invalidate plain-array length invariants', () => {
  const bodies = [
    `function forward(a) { grow?.(a) }
     export function f() { const a = [1]; forward(a); return length(a) }`,
    `export function f() { const a = [1]; grow?.(a); return length(a) }`,
    `function make() { const a = [1]; grow?.(a); return a }
     export function f() { return length(make()) }`,
  ]
  for (const [i, body] of bodies.entries()) {
    const src = `function grow(a) { a.push(7) }
      function length(a) { return a.length }\n${body}`, native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      is(f(), native(), `O${level}: optional array growth ${i}`)
      is(f(), native(), `O${level}: repeated optional array growth ${i}`)
    }
  }
})

test('interval proof: parameter length caches follow defaults and reject rebinding', () => {
  const sources = [
    `function get(a, b = a, c = b[3]) { return [b[0], c, b[b[0]] ?? -1] }
     export function f(n) {
       const a = new Int32Array(n)
       if (n) a[0] = 7
       return [get(a), get(a, new Int32Array([1, 2, 3, 4])), get(a)]
     }`,
    `function get(a, b = (a = new Int32Array([1, 2, 3, 4]))) { return [a[0], a[3]] }
     export function f(n) { return get(new Int32Array(n)) }`,
  ]
  for (const [i, src] of sources.entries()) {
    const native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) for (const watr of [false, true]) {
      const f = jz(src, { optimize: { level, sourceInline: false, watr } }).exports.f
      for (const n of [0, 1, 1, 4, 0])
        is(f(n), native(n), `O${level}, watr=${watr}: default sequence ${i}, length ${n}`)
    }
  }
})

test('interval proof: nullable parameter lengths stay behind their presence guards', () => {
  const sources = [
    `function read(a) { if (!a) return -2; return a[a[0]] ?? -1 }
     export function f(mode, n) { if (mode) var a = new Int32Array(n); return read(a) }`,
    `function read(a) { if (!a) return -2; return a[a[0]] ?? -1 }
     export function f(mode, n) {
       const a = mode === 0 ? null : mode === 1 ? undefined : new Int32Array(n)
       return read(a)
     }`,
    `function read(a, enabled) { if (!enabled) return -2; return a[a[0]] ?? -1 }
     export function f(mode, n) { return read(mode ? new Int32Array(n) : undefined, mode) }`,
    `function read(a = new Int32Array(0)) { if (!a) return -2; return a[a[0]] ?? -1 }
     export function f(mode, n) {
       if (mode === 0) return read(null)
       if (mode === 1) return read()
       return read(new Int32Array(n))
     }`,
  ]
  for (const [i, src] of sources.entries()) {
    const native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) for (const watr of [false, true]) {
      const f = jz(src, { optimize: { level, sourceInline: false, watr } }).exports.f
      for (const [mode, n] of [[0, 0], [0, 1], [1, 0], [2, 0], [2, 1], [2, 4], [0, 4], [2, 4]])
        is(f(mode, n), native(mode, n), `O${level}, watr=${watr}: nullable receiver ${i}, mode ${mode}, length ${n}`)
    }
  }
})

test('interval proof: an unknown incoming array opens every forwarded element range', () => {
  const src = `
    function get(a) { return a[a[0]] ?? -1 }
    function forward(a) { return get(a) }
    export function f(x) {
      const b = new Int32Array(4); b[0] = x
      return [forward(new Int32Array(4)), forward(b)]
    }`
  for (const source of [src, src.replace('forward(new Int32Array(4)), forward(b)', 'forward(b), forward(new Int32Array(4))')]) {
    const native = oracle(source).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(source, { optimize: { level, sourceInline: false } }).exports.f
      for (const x of [0, 0, 3, 4, 7, -1, 2147483647, 0])
        is(f(x), native(x), `O${level}: mixed incoming elements, value ${x}`)
    }
    if (!onKernel()) {
      const optimize = { level: 'speed', sourceInline: false, watr: false }
      const get = funcWat(compile(source, { optimize, wat: true }), 'get')
      ok(hasCheckedTypedAccess(`(module ${get})`), 'the dependent read remains checked after forwarding an unknown writer')
    }
  }
})

test('interval proof: forwarded lengths include dynamic, reassigned and defaulted arrays', () => {
  const bodies = [
    `export function f(n) {
       const a = Array(n).fill(1)
       return [forward([1]), forward(a), forward([1])]
     }`,
    `function get(a, b) { a = b; return forward(a) }
     export function f(n) { return get(new Int32Array(1), new Int32Array(n)) }`,
    `function get(a = new Int32Array(1)) { return forward(a) }
     export function f(n) { return [get(), get(new Int32Array(n)), get()] }`,
  ]
  for (const [i, body] of bodies.entries()) {
    const src = `function length(a) { return a.length }
      function forward(a) { return length(a) }\n${body}`, native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      for (const n of [0, 1, 1, 4, 8, 0, 1])
        is(f(n), native(n), `O${level}: length sequence ${i}, length ${n}`)
    }
  }
})

test('typed named properties: computed keys preserve buffer aliases and inherited accessors', () => {
  const src = `export function f(n, key) {
    key = String(key)
    const a = new Int32Array(n)
    const view = new Int32Array(a.buffer, n ? 4 : 0, n ? n - 1 : 0)
    const buffer = view?.['buffer'], alias = new Int32Array(buffer)
    if (n) alias[n - 1] = 7
    const data = new DataView(buffer), value = view[key]
    return [a[n - 1] ?? -1, a['buffer'].byteLength,
      view['length'], view['byteLength'], view['byteOffset'], view['BYTES_PER_ELEMENT'],
      data['byteLength'], data['byteOffset'], data['length'], data['BYTES_PER_ELEMENT'],
      value instanceof ArrayBuffer ? value.byteLength : value]
  }`
  const native = oracle(src).f
  for (const level of levels(0, 2, 3, 'size')) {
    const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
    for (const n of [0, 1, 1, 4, 0])
      for (const key of ['buffer', 'BYTES_PER_ELEMENT', 'length', 'byteLength', 'byteOffset', 'buffer\0', 'BYTES_PER_ELEMENT\0', 'unknown'])
        is(f(n, key), native(n, key), `O${level}: ${n} elements, property ${JSON.stringify(key)}`)
  }
})

test('typed named properties: element widths agree for every typed storage kind', () => {
  const ctors = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array']
    .filter(name => typeof globalThis[name] === 'function')
  const src = ctors.map((name, i) => `export function f${i}(n, key) {
    key = String(key)
    const a = new ${name}(n)
    const view = new ${name}(a.buffer, n ? ${globalThis[name].BYTES_PER_ELEMENT} : 0, n ? n - 1 : 0)
    return [a[key], view[key], a.BYTES_PER_ELEMENT, view?.['BYTES_PER_ELEMENT']]
  }`).join('\n')
  const native = oracle(src)
  for (const level of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize: { level, sourceInline: false } }).exports
    for (const [i, name] of ctors.entries()) for (const n of [0, 1, 4])
      is(wasm[`f${i}`](n, 'BYTES_PER_ELEMENT'), native[`f${i}`](n, 'BYTES_PER_ELEMENT'), `O${level}: ${name}, length ${n}`)
  }
})

test('interval proof: scalar relay bounds include missing values, defaults and reassignment', () => {
  const bodies = [
    ['missing read', `function relay(a, k) { return get(a, a[k]) }
      export function f(x) { const a = new Int32Array([1, 2, 3, 0]); return relay(a, x) }`],
    ['default parameter', `function relay(a, k = 7) { return get(a, k) }
      export function f(x) { const a = new Int32Array([1, 2, 3, 0]); return [relay(a, 0), relay(a)] }`],
    ['reassigned parameter', `function relay(a, k, x) { k = x; return get(a, k) }
      export function f(x) { const a = new Int32Array([1, 2, 3, 0]); return relay(a, 0, x) }`],
    ['closure-assigned parameter', `function relay(a, k, x) { const change = () => { k = x }; change(); return get(a, k) }
      export function f(x) { const a = new Int32Array([1, 2, 3, 0]); return relay(a, 0, x) }`],
    ['stored wrapping', `function put(a, value) { a[0] = value }
      export function f(x) { const a = new Int8Array([0, 11, 22, 33]); put(a, x); return get(a, a[0]) }`],
    ['empty array', `function relay(a) { return get(a, a[0]) }
      export function f(x) { return relay(new Int32Array(0)) }`],
  ]
  for (const [name, body] of bodies) {
    const src = `function get(a, k) { return a[k] ?? -1 }\n${body}`, native = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      for (const x of [0, 0, 1, 3, 4, -1, 7, 127, 128, 255, 256, 257, 0])
        is(f(x), native(x), `O${level}: ${name}, value ${x}`)
    }
  }
})

test('interval proof: relayed element facts are independent of prior compilations', () => {
  if (onKernel()) return
  const src = relayedElements(4)
  const other = src.replace('a[i] = (i + (n & 3)) & 3', 'a[i] = n')
  for (const level of levels(0, 2, 3, 'size'))
    assertCompileHistoryIndependent(src, [src, other, relayedElements(0), src],
      { optimize: { level, sourceInline: false } }, `O${level}: relayed elements`)
})

const INPUTS = [
  [1, 1], [2, 2], [-1, 1], [4, 1], [1, 4], [1.9, 1], [-0, 1],
  [NaN, 1], [Infinity, 1], [-Infinity, 1], [4294967297, 1],
  [-4294967295, 1], [2147483647, 1], [2147483648, 1],
]

test('interval proof: a named const carries conjunctive i32 bounds to a typed store', () => {
  const native = oracle(KERNEL).mark
  for (const optimize of levels(0, 2, 3)) {
    const wasm = jz(KERNEL, { optimize }).exports.mark
    for (const args of INPUTS)
      is(wasm(...args), native(...args), `O${optimize} (${args.map(String).join(', ')}): Node parity`)
  }
})

test('interval proof: named-guard WAT is raw at O0/O2/O3; sibling controls fail closed', () => {
  if (onKernel()) return // the self-compile kernel returns bytes, not host-inspectable WAT
  for (const level of levels(0, 2, 3)) {
    // (at the level off a checked access is told by its temporaries' names, which a shared slot loses)
    const optimize = level === 0 ? { level: 0, coalesceLocals: false } : level
    const named = compile(KERNEL, { optimize, wat: true })
    const inline = compile(INLINE, { optimize, wat: true })
    ok(!hasTypedBoundsTemp(named), `O${level}: named guard removes the typed bounds branch`)
    ok(!hasTypedBoundsTemp(inline), `O${level}: inline conjuncts establish the same finite hull`)
    ok(/i32\.load8_u/.test(named) && /i32\.store8/.test(named), `O${level}: guarded load/store remain live`)

    for (const [name, src] of [
      ['let flag', LET_FLAG],
      ['stale dependency', STALE_DEP],
      ['repeated structural key', REPEATED_KEY],
      ['effectful guard', EFFECTFUL_GUARD],
      ['call-mutated global', CALL_MUTATION],
      ['f64 coordinates', F64_COORDS],
      ['disjunctive guard', OR_GUARD],
      ['overflowing index', OVERFLOW_INDEX],
    ]) {
      ok(hasCheckedTypedAccess(compile(src, { optimize, wat: true })),
        `O${level}: ${name} retains a checked typed access`)
    }
    // (x stands below -2^31 + 5 where it held, so every index is below zero, no element of the array: checked, or
    // no access at an index at all)
    const wraps = compile(AFFINE_WRAP_GUARD, { optimize, wat: true })
    ok(hasCheckedTypedAccess(wraps) || !/i32\.(?:load8_u|store8)\s*\(i32\.add/.test(funcWat(wraps, 'mark')),
      `O${level}: wrapping affine guard leaves no unchecked typed access`)
  }
})

test('interval proof: effects, stale facts, NaN, signed values, and aliasing stay exact', () => {
  for (const optimize of levels(0, 2, 3)) {
    for (const [name, src, args] of [
      ['aliased read/write', KERNEL, [1, 1]],
      ['stale dependency', STALE_DEP, [1, 1]],
      ['repeated structural key', REPEATED_KEY, [123, 1]],
      ['effectful guard', EFFECTFUL_GUARD, [1, 1]],
      ['call-mutated global', CALL_MUTATION, []],
      ['f64 NaN', F64_COORDS, [NaN, 1]],
      ['f64 signed', F64_COORDS, [-1, 1]],
      ['f64 fractional', F64_COORDS, [1.5, 1]],
      ['f64 fractional integral sum', F64_COORDS, [1, 0.25]],
      ['overflowing index', OVERFLOW_INDEX, [1, 3]],
      ['wrapping affine guard', AFFINE_WRAP_GUARD, [-2147483648, 1]],
    ]) {
      const native = oracle(src).mark
      const wasm = jz(src, { optimize }).exports.mark
      is(wasm(...args), native(...args), `O${optimize}: ${name} matches Node`)
    }
  }
})

test('interval proof: output is independent of prior guard shapes', () => {
  const predecessors = [LET_FLAG, STALE_DEP, REPEATED_KEY, EFFECTFUL_GUARD, CALL_MUTATION, F64_COORDS, OR_GUARD]
  for (const optimize of levels(0, 2, 3)) {
    assertCompileHistoryIndependent(KERNEL, predecessors, { optimize }, `O${optimize} binary`)
    if (!onKernel())
      assertCompileHistoryIndependent(KERNEL, predecessors, { optimize, wat: true }, `O${optimize} WAT`)
  }
})

// Field bounds: a loop-carried cursor written only by xor / shift stays inside
// its power-of-two field (the bit-reversal permutation of every radix-2 FFT).
const BIT_REVERSAL = `
export let rev = (seed) => {
  const re = new Float64Array(256)
  for (let i = 0; i < 256; i++) re[i] = (i * seed) | 0
  let j = 0
  for (let i = 1; i < 256; i++) {
    let bit = 256 >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t }
  }
  let h = 0
  for (let i = 0; i < 256; i++) h = (h * 31 + re[i]) | 0
  return h
}`
// The same cursor leaving its field (the extra +1, a mask above the length)
// keeps its checked access.
const FIELD_ESCAPES = [
  ['affine step', `export let f = (n) => { const a = new Float64Array(64); let j = 0; for (let i = 0; i < n; i++) { j = (j ^ i) + 1; a[j] = i } return a[3] }`],
  ['mask above length', `export let f = (n) => { const a = new Float64Array(64); let j = 0; for (let i = 0; i < n; i++) { j ^= 64; a[j] = i } return a[3] }`],
]

test('interval proof: xor/shift cursors are proven inside their field', () => {
  const wat = compile(BIT_REVERSAL, { optimize: 3, wat: true })
  ok(!hasTypedBoundsTemp(wat), 'bit-reversal accesses are raw')
  const native = oracle(BIT_REVERSAL).rev
  for (const optimize of levels(0, 2, 3)) {
    const wasm = jz(BIT_REVERSAL, { optimize }).exports.rev
    is(wasm(1), native(1), `O${optimize}: permutation matches Node`)
    is(wasm(7), native(7), `O${optimize}: permutation of another fill matches Node`)
  }
  for (const [name, src] of FIELD_ESCAPES) {
    ok(hasCheckedTypedAccess(compile(src, { optimize: 3, wat: true })), `${name}: access stays checked`)
    is(jz(src).exports.f(100), oracle(src).f(100), `${name}: matches Node`)
  }
})

// A payload's integer type is not an accumulator bound. Only a finite trip
// count and a bound covering every stored element justify an i32 reduction.
const reduceTyped = (ctor, values, step = 'sum += a[i]', init = '0', bound = 'a.length') => `
export function f() {
  const a = new ${ctor}(${values})
  let sum = ${init}
  for (let i = 0; i < ${bound}; i++) { ${step} }
  return sum
}`

test('interval proof: typed reductions preserve overflow, signedness, misses and explicit wrapping', () => {
  const cases = [
    ['empty', reduceTyped('Uint8Array', '0')],
    ['bytes', reduceTyped('Uint8Array', '[0, 255, 128, 1]')],
    ['signed subtract', reduceTyped('Int16Array', '[-32768, 32767, -1]', 'sum -= a[i]')],
    ['i32 positive overflow', reduceTyped('Int32Array', '[2147483647, 2147483647]')],
    ['i32 negative overflow', reduceTyped('Int32Array', '[-2147483648, -2147483648]')],
    ['u32 payload', reduceTyped('Uint32Array', '[4294967295, 2147483648]')],
    ['near boundary', reduceTyped('Uint8Array', '[255, 255, 255]', 'sum += a[i]', '2147483000')],
    ['missing element', reduceTyped('Int32Array', '[1, 2]', 'sum += a[i + 1]')],
    ['returned compound assignment', reduceTyped('Int32Array', '[2147483647, 2147483647]').replace('return sum', 'return sum += 1')],
    ['returned postincrement', reduceTyped('Int32Array', '[2147483647, 2147483647]').replace('return sum', 'return sum++')],
    ['nested assignment', reduceTyped('Int32Array', '[2147483647, 2147483647]', 'sum = (sum += a[i])')],
    ['wrapping requested', reduceTyped('Int32Array', '[2147483647, 2147483647]', 'sum = (sum + a[i]) | 0')],
    ['fractional payload', reduceTyped('Float32Array', '[0.5, 1.25]')],
    ['clamped store keeps magnitude', reduceTyped('Int32Array', '[2147483647, 2147483647]').replace('return sum', 'const dst = new Uint8ClampedArray(1); dst[0] = sum; return dst[0]')],
  ]
  for (const optimize of levels(0, 2, 3, 'size')) for (const [name, src] of cases) {
    const expected = oracle(src).f(), wasm = jz(src, { optimize }).exports.f
    is(wasm(), expected, `${name}, O${optimize}`)
    is(wasm(), expected, `${name}, repeated call, O${optimize}`)
  }
  if (!onKernel()) {
    const functions = compile(cases[1][1], { optimize: 2, inspect: true }).inspect.functions
    const sum = Object.entries(functions.f.locals).find(([name]) => name.startsWith('sum'))?.[1]
    is(sum?.type, 'i32', 'bounded byte reduction stays integer')
  }
})

test('interval proof: reductions account for repeated regions and writes outside the counted loop', () => {
  const cases = [
    `const a = new Uint8Array([255, 255, 255]); let sum = 2147483000;
     for (let row = 0; row < 2; row++) for (let i = 0; i < 3; i++) sum += a[i]; return sum`,
    `const a = new Uint8Array([255, 255, 255]); let result = 0;
     for (let row = 0, sum = 2147483000; row < 2; row++) {
       for (let i = 0; i < 3; i++) sum += a[i]; result = sum
     } return result`,
    `const a = new Uint8Array([255, 255, 255]); let sum = 0;
     for (let i = 0; i < 3; i++) sum += a[i]; sum += 2147483647; return sum`,
    `const a = new Uint8Array([255, 255, 255]); let sum = 0;
     const change = () => { sum = 2147483647 };
     for (let i = 0; i < 3; i++) { change(); sum += a[i] } return sum`,
    `const a = new Int32Array([1, 2, 3]);
     function escape(p) { throw p }
     try { escape(a) } catch (p) { p[1] = 2147483647 }
     let sum = 0; for (let i = 0; i < 3; i++) sum += a[i]; return sum`,
    `let sum = 2147483600;
     for (let i = 0; i < 2; i++, i -= 0.5) sum += 20; return sum`,
    `let sum = 2147483600;
     for (let i = 0; i < 2; i -= 0.75, i++) sum += 20; return sum`,
    `let sum = 2147483600;
     for (let i = 0, saved = i--; i < 2; i++) sum += 20; return sum`,
  ]
  for (const optimize of levels(0, 2, 3, 'size')) for (const [i, body] of cases.entries()) {
    const src = `export function f() { ${body} }`
    is(jz(src, { optimize }).exports.f(), oracle(src).f(), `region/write ${i}, O${optimize}`)
  }
})


test('interval proof: typed-store assignment values retain the original magnitude', () => {
  const src = `export function f(key) {
    const a = new Int32Array([2147483647, 2147483647])
    let sum = 0; for (let i = 0; i < 2; i++) sum += a[i]
    const dst = new Int32Array(1); return dst[key] = sum
  }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const native = oracle(src).f, wasm = jz(src, { optimize }).exports.f
    for (const key of ['label', 0, 'label', '0', 'label'])
      is(wasm(key), native(key), `dynamic property ${key}, O${optimize}`)
  }
})

// A checked element read yields undefined (or, consumed by arithmetic, NaN) on
// its miss arm; the count of those arms is the count of checked reads (loop
// rotation copies a loop test's read).
// (the value, or its bits where the local that takes it holds them)
const missArms = (wat) => (wat.match(/\(else \((f64\.const nan\b|i64\.const 0x7ff8)/gi) || []).length
// (a miss arm is read by its NaN literal, kept inline: the speed tier pools float literals otherwise)
const NO_GUARDS = { level: 'speed', sentinelGuards: false, poolFloats: false }

// A loop exits where its test failed.
const LOOP_EXITS = {
  // `while (i < 5 && j < 3)` exits with j = 3, so a[3] reads past the array
  counters: `export function f(n) {
    const a = new Int32Array(3); a[0] = 11; a[1] = 22; a[2] = 33
    let i = 0, j = n & 1
    while (i < 5 && j < 3) { i++; j++ }
    const r = a[j]; return r === undefined ? -1 : r }`,
  // a stride-two counter passes its bound: from 1, `i += 2` exits at 11
  stride: `export function f(n) {
    const a = new Int32Array(11); for (let t = 0; t < 11; t++) a[t] = t
    let i = 1 + (n & 1)
    while (i < 10) i += 2
    const r = a[i]; return r === undefined ? -1 : r }`,
  // the test reads a[i] before comparing i, so the last test reads a[4]
  testRead: `export function f(n) {
    const a = new Int32Array(4); for (let t = 0; t < 4; t++) a[t] = t + 1
    let i = n & 1
    while (a[i] !== -1 && i < 4) i++
    return i }`,
  forTestRead: `export function f(n) {
    const a = new Int32Array(4); for (let t = 0; t < 4; t++) a[t] = t + 1
    let s = 0
    for (let i = n & 1; a[i] > 0 && i < 4; i++) s += 1
    return s }`,
}

test('interval proof: a loop exit is where its test failed, not where its body ran', () => {
  for (const optimize of levels(0, 2, 3, 'size')) for (const [name, src] of Object.entries(LOOP_EXITS)) {
    const native = oracle(src).f, wasm = jz(src, { optimize }).exports.f
    for (const n of [0, 1, 2, 3]) is(wasm(n), native(n), `${name}(${n}), O${optimize}`)
  }
  if (onKernel()) return
  for (const name of ['testRead', 'forTestRead'])
    ok(hasCheckedTypedAccess(compile(LOOP_EXITS[name], { optimize: NO_GUARDS, wat: true })), `${name}: the test's read stays checked`)
})

// On the true path of `x <= a[k]` the read hit, so k is an element index there: the
// body's read of another array of that length at k needs no check.
test('interval proof: a relational test on a typed read bounds its index where it held', () => {
  const src = `export function f(n) {
    const a = new Float64Array(8), b = new Float64Array(8)
    for (let t = 0; t < 8; t++) { a[t] = t * 1.5; b[t] = t + 0.25 }
    let k = 7, s = 0
    while (n <= a[k]) { s += b[k]; k-- }
    return s + k * 1000 }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const native = oracle(src).f, wasm = jz(src, { optimize }).exports.f
    for (const n of [-1, 0, 5, 20, NaN, -Infinity]) is(wasm(n), native(n), `f(${n}), O${optimize}`)
  }
  if (onKernel()) return
  // `a[k] + 0` is the same test (undefined + 0 is NaN), with no read to hit
  const plain = src.replace('n <= a[k]', 'n <= a[k] + 0')
  is(oracle(plain).f(-1), oracle(src).f(-1))
  // (on the loop as written: a specialized copy of `plain` leaves where a read misses, optimize/specialize.js)
  // (in the rounds: the test ahead of them reads a[7])
  const rounds = (text) => text.slice(text.lastIndexOf('(loop'))
  const checked = (s) => missArms(rounds(funcWat(compile(s, { optimize: { ...NO_GUARDS, specializeLoops: false }, wat: true }), 'f')))
  is(checked(plain) - checked(src), 1, 'the body read b[k] is unchecked where the test read hit')
})

// Proofs are per occurrence: a[k] where k is bounded is unchecked even though
// the same text a[k] later reads with an unbounded k (which keeps its check).
test('interval proof: an access keeps its own proof beside an unprovable twin', () => {
  const src = `export function f(n) {
    const a = new Int32Array(4)
    for (let t = 0; t < 4; t++) a[t] = t + 10
    let k = 0, s = 0
    for (let t = 0; t < 4; t++) { k = t; s += a[k] }
    k = n | 0
    const r = a[k]
    return s * 100 + (r === undefined ? -1 : r) }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const native = oracle(src).f, wasm = jz(src, { optimize }).exports.f
    for (const n of [0, 3, 4, -1, 2147483647]) is(wasm(n), native(n), `f(${n}), O${optimize}`)
  }
  if (onKernel()) return
  is(missArms(funcWat(compile(src, { optimize: NO_GUARDS, wat: true }), 'f')), 1, 'the unbounded read alone is checked')
})

// A stack cursor pushed once per outer iteration and popped by an inner loop
// rises by at most 1 an iteration: its store and read stay unchecked. The
// pop's own test bounds it below (`k > 0`).
test('interval proof: a cursor that also falls keeps its rise budgeted', () => {
  const src = `export function f(seed) {
    const st = new Int32Array(16)
    let k = 0, s = seed | 0
    for (let q = 0; q < 15; q++) {
      s = (s * 1103515245 + 12345) | 0
      while (k > 0 && (s & 7) < 3) { k--; s = (s * 1103515245 + 12345) | 0 }
      st[k] = q + st[k]
      k++
    }
    let h = 0
    for (let i = 0; i < 16; i++) h = (h * 31 + st[i]) | 0
    return h + k }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const native = oracle(src).f, wasm = jz(src, { optimize }).exports.f
    for (const seed of [1, 7, 12345, -3]) is(wasm(seed), native(seed), `f(${seed}), O${optimize}`)
  }
  if (onKernel()) return
  ok(!hasCheckedTypedAccess(compile(src, { optimize: NO_GUARDS, wat: true })), 'the stack store and read are unchecked')
})

test('typed named properties: returned buffers survive later allocations', () => {
  const src = `function make(n, key) {
    const a = new Int32Array(n)
    a[0] = 42; a[n - 1] = 99
    return a[String(key)]
  }
  function churn(n) { const a = new Int32Array(n); a.fill(7); return a[0] ?? 0 }
  export function f(n, key) {
    const buffer = make(n, key)
    let total = 0
    for (let i = 0; i < 20; i++) total += churn(n)
    const view = new Int32Array(buffer)
    return [view.length, view[0], view[n - 1], total]
  }`
  const expected = oracle(src).f
  for (const level of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
    for (const n of [0, 1, 1, 32, 0, 32])
      for (const key of ['buffer', 'BYTES_PER_ELEMENT', 'buffer'])
        is(f(n, key), expected(n, key), `O${level}: retained ${key}, length ${n}`)
  }
})

test('interval proof: returned fresh typed arrays transfer their entry element domain', () => {
  const producers = [
    ['const a = new Int32Array([1, 2, 3, 0]); return a', [0, 3]],
    ['const a = new Int32Array(4); a[0] = 2; return a', [0, 2]],
    ['const a = new Int32Array(4); a.fill(3, 0, 1); return a', [0, 3]],
    ['const a = new Int32Array(4); initialize(a); return a', [0, 3]],
    ['return new Int32Array([1, 2, 0])', [0, 2]],
  ]
  for (const [producer, range] of producers) for (const direct of [false, true]) {
    const factory = `function initialize(a, x = (a.fill(3), 0)) {} function make() { ${producer} }`
    const caller = `function read(a) { return a[a[0]] }
      export function f() { ${direct ? 'return read(make())' : 'const a = make(); return read(a)'} }`
    const src = direct ? caller + factory : factory + caller
    const host = oracle(src).f
    for (const level of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      is(f(), host(), `O${level}: ${direct ? 'direct call' : 'local result'}`)
      is(f(), host(), `O${level}: each call owns its result`)
    }
    if (!onKernel()) is(compile(src, { optimize: { level: 2, sourceInline: false }, inspect: true })
      .inspect.functions.read.params[0].arrayElemRange, range, 'the transferred hull reaches the consumer')
  }
})

test('interval proof: typed fill closes writer effects without retaining result aliases', () => {
  for (const [ctor, value, range] of [
    ['Int32Array', -1, [-1, 0]], ['Uint8Array', -1, [0, 255]],
    ['Int16Array', 3, [0, 3]], ['Uint8ClampedArray', 300, [0, 255]],
  ]) {
    const src = `function fill(a) { a.fill(${value}, 0, 1) }
      function read(a) { return a[0] }
      export function f(n) { const a = new ${ctor}(n | 0); fill(a); return [read(a), a.length] }`
    const host = oracle(src).f
    for (const level of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      for (const n of [0, 1, 4, 4, 0, 4]) is(f(n), host(n), `${ctor}/O${level}: length ${n}`)
    }
    if (!onKernel()) is(compile(src, { optimize: { level: 2, sourceInline: false }, inspect: true })
      .inspect.functions.read.params[0].arrayElemRange, range, 'intrinsic fill contributes stored values')
  }
  const src = `function make(n = 4) {
      if (n < 0) throw 9
      const a = new Int32Array(n); a.fill(3, -3, -1); return a
    }
    function read(a) { return a[a[0]] }
    export function f(n) {
      try { const a = make(n), b = make(); a.fill(7, 0, 1); return [read(a), b[0], b[1], a.length] }
      catch(e) { return e }
    }`
  const host = oracle(src).f
  for (const level of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
    for (const n of [undefined, 0, 1, 4, 4, -1, 2, 4]) is(f(n), host(n), `O${level}: defaults/error/reuse ${n}`)
  }
})

test('interval proof: returned array domains reject retained and mutated aliases', () => {
  const sources = [
    `let held; function make() { const a = new Int32Array([1, 2, 0]); held = a; return a }
      export function f() { const a = make(); held[0] = 9; return read(a) }`,
    `let change; function make() { const a = new Int32Array([1, 2, 0]); change = () => { a[0] = 9 }; return a }
      export function f() { const a = make(); change(); return read(a) }`,
    `let held; function make() { const a = new Int32Array([1, 2, 0]); held = a.buffer; return a }
      export function f() { const a = make(); const b = new Int32Array(held); b[0] = 9; return read(a) }`,
    `const a = new Int32Array([1, 2, 0]); function make() { return a }
      export function f() { const b = make(); a[0] = 9; return read(b) }`,
    `function make(a = new Int32Array([1, 2, 0])) { return a }
      export function f() { const a = new Int32Array([9]); return read(make(a)) }`,
    `function make() { const a = new Int32Array([1, 2, 0]); const b = a.fill(0); b[0] = 9; return a }
      export function f() { return read(make()) }`,
    `let held; function make() { const a = new Int32Array([1, 2, 0]); held = a.fill(1).buffer; return a }
      export function f() { const a = make(); const b = new Int32Array(held); b[0] = 9; return read(a) }`,
    `function make() { const a = new Int32Array([1, 2, 0]); return a }
      export function f() { const a = make(), b = a; b[0] = 9; return read(a) }`,
    `function make() { const a = new Int32Array([1, 2, 0]); return a }
      function change(a, x = (a[0] = 9)) {}
      export function f() { const a = make(); change(a); return read(a) }`,
  ].map(src => `function read(a) { return a[a[0]] } ${src}`)
  for (const src of sources) {
    const host = oracle(src).f
    for (const level of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      is(f(), host(), `O${level}: alias mutation remains visible`)
      is(f(), host(), `O${level}: repeated alias mutation remains visible`)
    }
  }
  if (onKernel()) return
  for (const src of sources.slice(0, 7)) ok(!compile(src, { optimize: { level: 2, sourceInline: false }, inspect: true })
    .inspect.functions.read.params[0].arrayElemRange, 'an escaped/shared allocation has no fresh-result contract')
})

test('interval proof: fill and fresh returns require their own intrinsic and callable identities', () => {
  const fixtures = [
    ['Int32Array', 'a.fill()', [0, 0]],
    ['Int32Array', 'a.fill(1.5)', null],
    ['Int32Array', 'a.fill(NaN)', null],
    ['Float32Array', 'a.fill()', null],
    ['Float64Array', 'a.fill()', null],
    ['Int32Array', 'a.fill = () => { a[0] = 9 }; a.fill(1)', null],
    ['Int32Array', 'const start = () => { a[0] = 9; return 1 }, held = start; a.fill(1, held())', null],
    ['Int32Array', 'a.fill({ valueOf() { a[0] = 9; return 1 } }, 1)', null],
  ]
  for (const [ctor, action, range] of fixtures) {
    const src = `function make() { const a = new ${ctor}(4); ${action}; return a }
      function read(a) { return a[a[0]] }
      export function f() { return read(make()) }`
    const host = oracle(src).f
    for (const level of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
      is(f(), host(), `${ctor}/O${level}: ${action}`)
      is(f(), host(), `${ctor}/O${level}: repeat after possible coercion/throw`)
    }
    if (!onKernel()) is(compile(src, { optimize: { level: 2, sourceInline: false }, inspect: true })
      .inspect.functions.read.params[0].arrayElemRange ?? null, range, 'only a closed intrinsic integer writer publishes a hull')
  }
  const src = `function make() { return new Int32Array([1, 2, 0]) }
    function read(a) { return a[a[0]] }
    function via(make) { return read(make()) }
    function forward() { return make() }
    export function f(which) { return which ? via(() => new Int32Array([9])) : read(forward()) }`
  const host = oracle(src).f
  for (const level of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize: { level, sourceInline: false } }).exports.f
    for (const which of [0, 0, 1, 0]) is(f(which), host(which), `O${level}: callee identity ${which}`)
  }
})

test('interval proof: expression returns expose module element storage', () => {
  for(const [body, unwrap] of [
    ['X', x=>x], ['(0,X)', x=>x], ['which?X:X', x=>x],
    ['[X]', x=>x[0]], ['({value:X})', x=>x.value],
    ['forward(X)', x=>x],
  ])for(const ctor of ['Float64Array','Int32Array']) {
    const src=`const X=new ${ctor}(2),OUT=new Float64Array(2);
      const forward=a=>a;export const view=which=>${body};export const result=()=>OUT;
      function first(x){if(x!==x)return 0;if(x===Infinity||x===-Infinity)return -0;return x}
      function second(x){if(x!==x)return 1;if(x===Infinity||x===-Infinity)return -1;return x*2}
      export function run(){for(let i=0;i<2;i++)OUT[i]=first(X[i])+second(X[i])}`
    for(const optimize of levels(0,1,2,3,'size')) {
      const got=jz(src,{optimize}).exports,want=oracle(src)
      for(const value of [-0,-0,0.25,2147483647,-2147483648,NaN,Infinity,-Infinity,3e-310,-0]) {
        unwrap(got.view(1)).fill(value);unwrap(want.view(1)).fill(value)
        got.run();want.run()
        is([...got.result()],[...want.result()],`${ctor}, ${body}, O${optimize}, ${value}`)
      }
    }
  }
})

test('interval proof: implicit parameter returns invalidate caller storage facts', () => {
  for(const body of ['a','(0,a)','which?a:a','[a]','({value:a})']) {
    const unwrap=body==='[a]'?'[0]':body==='({value:a})'?'.value':''
    for(const init of ['[1]','new Int32Array(1)','new Float64Array(1)']) {
      const src=`const forward=(a,which)=>${body};
        function read(a){let out=0;for(let i=0;i<a.length;i++)out+=a[i];return out}
        export function f(v){const a=${init};const b=forward(a,1)${unwrap};
          b[0]=v;${init==='[1]'?'b.push(7);':''}return[read(a),a.length]}`
      for(const level of levels(0,1,2,3,'size')) {
        const opts={optimize:{level,sourceInline:false}},got=jz(src,opts).exports.f,want=oracle(src).f
        for(const value of [1,1,0.25,2147483647,-2147483648,NaN,1])
          is(got(value),want(value),`${init}, ${body}, O${level}, ${value}`)
      }
    }
  }
})

test('interval proof: every conjunct of a test bounds its arm, a ternary\'s as an if\'s', () => {
  // `i >= 0 && i < a.length ? a[i] : d`: each conjunct bounds `i` from the same
  // state, so the arm reads within both.
  for (const [label, body] of [
    ['ternary', 'return (j >= 0 && j < nx.length) ? nx[j] : -1'],
    ['ternary, bound first', 'return (j < nx.length && j >= 0) ? nx[j] : -1'],
    ['if', 'if (j >= 0 && j < nx.length) return nx[j]; return -1'],
  ]) {
    const src = `let nx = new Int32Array(64)
      export let fill = () => { let i = 0; while (i < 64) { nx[i] = i * 3 - 7; i++ } }
      export let f = (j) => { j = j | 0; ${body} }`
    const js = oracle(src); js.fill()
    for (const optimize of levels(0, 2, 'speed')) {
      const m = jz(src, { optimize }).exports; m.fill()
      for (const j of [0, 1, 63, 64, 65, -1, -64, 2147483647, -2147483648, 4294967296 + 5, 3.75, NaN])
        is(m.f(j), js.f(j), `${label} f(${j}) at ${optimize}`)
    }
    if (onKernel() || belowOpt(2)) continue
    const text = funcWat(compile(src, { optimize: 'speed', wat: true }), 'f')
    is((text.match(/i32\.load/g) || []).length, 1, `${label}: one read`)
    ok(!/i32\.shr_u/.test(text), `${label}: the read tests no length past the guard`)
  }
})

// Each loop's fixpoint walks its body several times and every walk reruns the
// loops inside it, so a deep nest cost 5^depth walks: eight counted loops took
// over half a minute to compile.
test('interval proof: an eight-deep nest compiles, its reads in bounds', () => {
  const v = Array.from({ length: 8 }, (_, i) => 'i' + i)
  let body = `s += a[${v.join(' + ')}]`
  for (let i = v.length - 1; i >= 0; i--) body = `for (let ${v[i]} = 0; ${v[i]} < n; ${v[i]}++) { ${body} }`
  const src = `export let f = (n) => { const a = new Float64Array(16); for (let k = 0; k < 16; k++) a[k] = k * 0.5; let s = 0; ${body}; return s }`
  for (const optimize of levels(2)) is(jz(src, { optimize }).exports.f(2), oracle(src).f(2), `f(2) at ${optimize}`)
})

// A test that bounds a name and then writes it leaves the name where the write
// did: `i < n && s[i++] !== 0` runs its body with `i` up to n itself, so a read
// at `i` there is checked and a step of it is no step under the bound.
test('interval proof: a name a test bounds and then writes is not held to the bound in the body', () => {
  const src = `export let typed = () => { const s = new Uint8Array([1, 1, 1, 1]), t = new Float64Array([5, 6, 7, 8]); let i = 0, r = 0; const n = 4
      while (i < n && s[i++] !== 0) { r += t[i] === undefined ? 100 : t[i] } return r }
    export let array = () => { const s = [1, 1, 1, 1], t = [5, 6, 7, 8]; let i = 0, r = 0; while (i < 4 && s[i++] !== 0) { r += t[i] === undefined ? 100 : t[i] } return r }
    export let length = () => { const s = new Uint8Array([1, 1, 1, 1]), t = new Float64Array([5, 6, 7, 8]); let i = 0, r = 0; while (i < t.length && s[i++] !== 0) { r += t[i] ?? 100 } return r }
    export let stepped = () => { const t = new Float64Array([5, 6, 7, 8]); let r = 0; for (let i = 0; i < 4 && (i += 2) > 0; ) { r += t[i] ?? 100 } return r }
    export let stored = () => { const s = new Uint8Array([1, 1, 1, 1]), t = new Uint8Array(4), u = new Uint8Array(4); let i = 0; while (i < 4 && s[i++] !== 0) { t[i] = 7 } return [Array.from(t), Array.from(u)] }
    export let word = (k) => { let b = 3 | 0, c = 0; while (b < 10 && (b = k | 0) !== 7) { b++; if (++c > 2) break } return [b, b + 0.5, c] }
    export let after = (k) => { const t = new Float64Array([5, 6, 7, 8]); let i = 9, r = 0, c = 0; while ((i = k & 3) >= 0 && i < 4 && c++ < 3) { r += t[i] } return r }
    export let own = () => { const a = [1, 2, 3, 4]; let i = 0, r = 0; while (i < a.length && a[i++] > 0) { r += a[i] ?? 100 } return r }
    export let down = () => { const t = new Float64Array([5, 6, 7, 8]); let i = 3, r = 0; while (i >= 0 && t[i--] > 0) { r += t[i] ?? 100 } return r }
    export let sequence = () => { const t = new Float64Array([5, 6, 7, 8]); let i = 0, r = 0; while (i < 4 && (i++, true)) { r += t[i] ?? 100 } return r }
    export let inner = () => { const t = new Float64Array([5, 6, 7, 8]); let i = 0, r = 0; while (i >= 0 && (i < 4 && t[i++] > 0)) { r += t[i] ?? 100 } return r }
    export let two = () => { const t = new Float64Array([5, 6, 7, 8]); let i = 0, j = 0, r = 0; while (i < 4 && j < 4 && (j = i + 4) > 0 && i++ >= 0) { r += (t[i] ?? 100) + (t[j] ?? 1000) } return r }
    export let either = () => { const t = new Float64Array([5, 6, 7, 8]); let i = 3, r = 0; if (!(i >= 4 || t[i++] === 0)) { r += t[i] ?? 100 } return r }
    export let value = () => { const t = new Float64Array([5, 6, 7, 8]); let i = 3; return i < 4 && i++ >= 0 && (t[i] ?? 100) }`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = jz(src, { optimize }).exports
    for (const name of ['typed', 'array', 'length', 'stepped', 'stored', 'own', 'down', 'sequence', 'inner', 'two', 'either', 'value']) is(m[name](), host[name](), `${name} at ${optimize}`)
    for (const k of [2147483647, 2, 7]) { is(m.word(k), host.word(k), `word(${k}) at ${optimize}`); is(m.after(k), host.after(k), `after(${k}) at ${optimize}`) }
  }
})

test('interval proof: a bound that code answers holds a local to it, and no name that code moves', () => {
  // `q.n` may run a getter, and `|` a valueOf, wherever some object of the program has one: what they answer
  // bounds the name compared all the same, unless they may have moved it since it was read.
  const pre = `let g = 0
    const o = { get n() { g = 40; return 7 } }, p = { n: 5 }, w = { valueOf() { g = 40; return 7 } }
    const make = (k) => { const a = new Float64Array(8); a[k & 7] = k + 1; return a }\n`
  const local = `${pre}export let f = (k) => { const a = make(k), q = k & 1 ? o : p, i = k & 255; return i < (q.n & 7) ? a[i] : -1 }
    export let below = (k) => { const a = make(k), q = k & 1 ? o : p, i = k & 255; if (i >= (q.n & 7)) return -1; return a[i] }
    export let converted = (k) => { const a = make(k), i = k & 255; return i < (w & 7) ? a[i] : -1 }`
  const moved = `${pre}export let f = (k) => { const a = make(k), q = k & 1 ? o : p; g = k & 255; return g < (q.n & 7) ? a[g] ?? 100 : -1 }
    export let below = (k) => { const a = make(k), q = k & 1 ? o : p; g = k & 255; if (g >= (q.n & 7)) return -1; return a[g] ?? 100 }
    export let converted = (k) => { const a = make(k); g = k & 255; return g < (w & 7) ? a[g] ?? 100 : -1 }`
  for (const src of [local, moved]) {
    const js = oracle(src)
    for (const optimize of levels(0, 2, 'size', 'speed')) {
      const m = jz(src, { optimize }).exports
      for (const name of ['f', 'below', 'converted']) for (const k of [0, 1, 3, 4, 5, 6, 7, 8, 263]) is(m[name](k), js[name](k), `${name}(${k}) at ${optimize}`)
    }
  }
  if (onKernel()) return
  // (at the level off a checked access is told by its temporaries' names, which a shared slot loses)
  const raw = { optimize: { level: 0, coalesceLocals: false }, wat: true }
  ok(!hasTypedBoundsTemp(compile(local, raw)), 'the reads by a local need no test of their own')
  const text = compile(moved, raw)
  for (const name of ['f', 'below', 'converted']) ok(hasTypedBoundsTemp(funcWat(text, name)), `${name}: the read by the name the code moves keeps its own`)
})

// A hull past any real receiver versions no loop (loop-versioning-nest.js NO_REAL_LENGTH): a
// word field read through a word operator (`st.p >>> 3`: [0, 2^29 - 1], a bit reader's byte
// offset) asks a receiver of 2^29 elements, so the version's guard failed for every real one
// and only its checked twin ran. The access stays checked in the one loop left, which answers
// as the twin did: a read past the end is undefined (`| 0` makes it 0, arithmetic NaN), a
// store past the end does nothing. A mask's range is under the limit (`& 255`): beside it in
// one loop, its candidate still versions the loop, the field's read checked there. So is an
// interval product of values the walk knows (`base[j * stride]`, an FFT plan's twiddle read:
// [0, 1023 * 1024]), which only a relation the walk keeps no record of (`j * stride < n / 2`)
// would tighten: its guard stays as it was.
test('interval proof: a hull past any real receiver versions no loop', () => {
  const src = `export let read = (d, st, n) => {
      let s = 0
      for (let c = 0; c < n; c++) { const b = st.p >>> 3; s = (s + (d[b] | 0) + (d[b + 1] | 0) * 256) | 0; st.p += 13 }
      return s
    }
    export let run = (len, n) => {
      const d = new Uint8Array(len)
      for (let i = 0; i < len; i++) d[i] = (i * 37 + 11) & 255
      const st = { p: 0 }
      return [read(d, st, n), st.p]
    }
    export let past = (len) => {
      const d = new Uint8Array(len), st = { p: 0 }
      let missing = 0, nan = 0
      for (let c = 0; c < 8; c++) { const b = st.p >>> 3; if (d[b] === undefined) missing++; if (Number.isNaN(d[b] + 1)) nan++; d[b + 2] = 7; st.p += 64 }
      return [missing, nan, d.length, Array.from(d)]
    }
    export let mix = (t, d, st, n) => {
      let s = 0
      for (let c = 0; c < n; c++) { s += t[(c * 7) & 255] + (d[st.p >>> 3] | 0); st.p += 5 }
      return s
    }
    export let both = (n) => {
      const t = new Float64Array(n), u = new Float64Array(2 * n), d = new Uint8Array(40)
      for (let i = 0; i < n; i++) t[i] = i * 0.5
      for (let i = 0; i < 2 * n; i++) u[i] = i * 0.25
      for (let i = 0; i < 40; i++) d[i] = i * 3
      return [mix(t, d, { p: 0 }, 100), mix(u, d, { p: 8 }, 100)]
    }
    export let plan = (k) => {
      const n = 1 << ((k & 7) + 4), half = n >> 1
      const base = new Float64Array(half)
      for (let i = 0; i < half; i++) base[i] = i * 0.5
      const tw = new Float64Array(n)
      let ti = 0
      for (let len = 2; len <= n; len <<= 1) { const h = len >> 1, stride = (n / len) | 0; for (let j = 0; j < h; j++) tw[ti++] = base[j * stride] }
      return tw
    }
    export let sums = () => [2, 4, 6].map(k => { const tw = plan(k); let s = 0; for (let i = 0; i < tw.length; i++) s += tw[i] * (i + 1); return s })`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = jz(src, { optimize }).exports
    // (the data shorter than the reads: those past it answer 0 through `| 0`)
    for (const [len, n] of [[16, 30], [64, 30], [256, 40]]) is(m.run(len, n), host.run(len, n), `run(${len}, ${n}) at ${optimize}`)
    for (const len of [8, 40, 100]) is(m.past(len), host.past(len), `past(${len}) at ${optimize}`)
    is(m.both(256), host.both(256), `both at ${optimize}`)
    is(m.sums(), host.sums(), `sums at ${optimize}`)
  }
  const wat = compile(src, { optimize: 'speed', wat: true })
  const consts = (name) => new Set([...funcWat(wat, name).matchAll(/\(i64\.const (\d+)\)/g)].map(m => +m[1]))
  ok(!consts('read').has(2 ** 29 - 1), 'the word operator over a field bounds no guard')
  ok(consts('mix').has(255) && !consts('mix').has(2 ** 29 - 1), 'the mask still versions the loop, the field read checked in it')
  ok(consts('plan').has(1023 * 1024), 'the interval product keeps its guard')
})

// The veto is the top's alone, whatever began the hull: one two tests found after a word
// operator over an unknown value (`(u * 255.0) | 0` clamped to [0, 255]) asks a table of
// 256, and its guard passes, so its nest is versioned and the lift behind the version
// stays. examples/plasma, the shape below, lost its whole lift (585 f64x2 to none, 1.5
// times slower) to a veto that read where a hull began in place of where it ends.
test('interval proof: a hull the tests found versions its nest, whatever a word operator began it with', () => {
  const src = `let lut, W = 0, H = 0, buf
    export let resize = (w, h) => { W = w; H = h; buf = new Uint32Array(w * h); lut = new Int32Array(256); let i = 0; while (i < 256) { lut[i] = (i * 3) | 0; i++ } return buf }
    export let frame = (t, k) => { let y = 0; while (y < H) { let x = 0; while (x < W) { const u = Math.sin(x * 0.1 + t) * 0.5 + 0.5; let idx = (u * k) | 0; if (idx < 0) idx = 0; if (idx > 255) idx = 255; buf[y * W + x] = lut[idx]; x++ } y++ } }
    export let sum = (w, h, t, k) => { resize(w, h); frame(t, k); let s = 0; for (let i = 0; i < buf.length; i++) s = (s * 31 + buf[i]) >>> 0; return s }
    export let wide = (px, st, n) => { let s = 0; for (let i = 0; i < n; i++) { s += px[st.p >>> 3] | 0; st.p += 9 } return s }
    export let both = () => { const px = new Float64Array(40); for (let i = 0; i < 40; i++) px[i] = i * 1.5; return wide(px, { p: 0 }, 60) }`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = jz(src, { optimize }).exports
    for (const [w, h, t, k] of [[48, 32, 0.3, 255], [17, 5, 2, 255], [48, 32, 0.3, 1e9], [9, 9, 1, -400], [8, 8, 0, NaN], [1, 1, 0, 255], [0, 4, 0, 255]])
      is(m.sum(w, h, t, k), host.sum(w, h, t, k), `sum(${w}, ${h}, ${t}, ${k}) at ${optimize}`)
    is(m.both(), host.both(), `both at ${optimize}`)
  }
  const wat = compile(src, { optimize: 'speed', wat: true })
  ok((wat.match(/f64x2\./g) || []).length > 20, `the clamped index's nest is versioned and lifted (${(wat.match(/f64x2\./g) || []).length} f64x2)`)
  const consts = (name) => new Set([...funcWat(wat, name).matchAll(/\(i64\.const (\d+)\)/g)].map(m => +m[1]))
  ok(!consts('wide').has(2 ** 29 - 1), 'the word operator over a field still bounds no guard')
})

// The widening join takes an end the back edge moved past the entry's to the word's end, and the
// verify pass may then move the other end: a remainder's dividend of either sign answers both
// signs. Zero is tried first for an end that moves toward it without crossing: a carried
// remainder entered above zero (`let h = 1; … h = (h + 1) % 1000`) is held no less than zero, as
// one entered at zero was, and one entered below it no more.
test('interval proof: an end that moves toward zero stops there before the word\'s end', () => {
  const prior = ctx.func
  // (a loop no count bounds: nine trips would bound a fall by themselves)
  const hull = (init, step) => {
    const after = ['()', 'take', 'h'], bindings = new Map([['h', undefined]]), calls = new Map([[after, undefined]])
    const body = [';', ['let', ['=', 'h', init]], ['while', ['()', 'more'], step], after]
    try { ctx.func = createActiveFunction({ body }); scanIntervalIdx(body, () => null, { calls, bindings }) } finally { ctx.func = prior }
    const v = bindings.get('h')
    return v && [v.lo, v.hi, v.nz]
  }
  is(hull(1, ['=', 'h', ['%', ['+', 'h', 1], 1000]]), [0, 999, true], 'entered at 1: the lower end at zero')
  is(hull(0, ['=', 'h', ['%', ['+', 'h', 1], 1000]]), [0, 999, true], 'entered at 0')
  is(hull(5, ['=', 'h', ['%', ['+', 'h', 3], 4]]), [0, 5, true], 'a first back edge below the entry')
  is(hull(1, ['=', 'h', ['%', ['+', ['*', 'h', 31], 7], 65521]]), [0, 65520, true], 'a product under the remainder')
  is(hull(-1, ['=', 'h', ['u-', ['%', ['-', 1, 'h'], 8]]]), [-7, 0, false], 'entered below zero: the upper end at zero')
  // (a count that falls while it is above zero, a word halved: neither passes zero)
  is(hull(3, ['=', 'h', ['?:', ['>', 'h', 0], ['-', 'h', 1], 'h']]), [0, 3, true], 'a fall a test stops at zero')
  is(hull(-3, ['=', 'h', ['?:', ['<', 'h', 0], ['+', 'h', 1], 'h']]), [-3, 0, true], 'a rise a test stops at zero')
  is(hull(300, ['=', 'h', ['>>', 'h', 1]]), [0, 300, true], 'a word halved')
  // (an end that goes on through zero goes to the word's end and then opens, as it did)
  is(hull(3, ['=', 'h', ['-', 'h', 2]]), [-Infinity, 3, true], 'a fall through zero')
  is(hull(-3, ['=', 'h', ['+', 'h', 2]]), [-3, Infinity, true], 'a rise through zero')
})

// An element of a float array is a float. The integers a typed array's element holds
// (layout.js intElemSpan) are the integer widths' alone: a half float rides the 16-bit
// code and a double the widest, and either valued as its width's integers would round
// nothing, truncate nothing and leave no remainder by one.
test('interval proof: an element of a float array is no integer', () => {
  const kernel = (ctor, value) => `(n, k) => { const a = new ${ctor}(n); for (let i = 0; i < n; i++) a[i] = ${value}
    let s = 0; for (let i = 0; i < a.length; i++) { const x = a[i]; s += Math.floor(x) + (x | 0) + (x === Math.trunc(x) ? 1 : 0) + x % 1 } return s }`
  const src = `export let doubles = ${kernel('Float64Array', '(i + k) * 0.75')}
    export let singles = ${kernel('Float32Array', '(i + k) * 0.75 - 3')}
    export let halves = ${kernel('Float16Array', '(i + k) * 0.75')}`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = jz(src, { optimize }).exports
    for (const name of ['doubles', 'singles', 'halves']) for (const [n, k] of [[0, 0], [1, 1], [7, 0], [300, 3]])
      is(m[name](n, k), host[name](n, k), `${name}(${n}, ${k}) at ${optimize}`)
  }
})

test('interval proof: an element read that is a statement of its own hands the statement after it nothing', () => {
  // A read proven inside its array (`a[1];`, the unused result of a spliced `first(a)`) answered the
  // walk of its list with the proof, a boolean the declaration after it took for a value: the compiler
  // threw. At the level off the read stands as written; above it a spliced call's does.
  const progs = {
    'a typed read, then let': `export let f = (n) => { const a = new Float64Array(4); a[1] = n; a[1]; let h = 2; return h + a[1] }`,
    'a typed read, then const': `export let f = (n) => { const a = new Float64Array(4); a[1] = n; a[0]; const h = 3; return h + a[1] }`,
    'an array\'s read, then let': `export let f = (n) => { const a = [1, 2, 3]; a[1]; let h = n; return h + a[2] }`,
    'a read past the end, then let': `export let f = (n) => { const a = new Float64Array(4); a[9]; let h = n; return h }`,
    'a read, a declaration, a loop': `export let f = (n) => { const a = new Float64Array(4); a[1]; let h = 0; for (let i = 0; i < 4; i++) h += a[i] + n; return h }`,
    'a call\'s unused result': `const first = (d) => d[0]
      export let f = (n) => { const a = new Float64Array(4); a[0] = n; first(a); let h = 1; first(a); const k = 2; return h + k + a[0] }`,
    'a strip\'s unused result': `export let scale = (d, s, n, g) => { for (let i = 0; i < n; i++) d[i] = s[i] * g; return d[0] }
      export let f = (n) => {
        const a = new Float64Array(8)
        for (let i = 0; i < 8; i++) a[i] = i + n
        scale(a.subarray(1), a, 7, 0.5)
        let h = 0
        for (let i = 0; i < 8; i++) h = h * 3 + a[i]
        return h
      }`,
  }
  for (const [label, src] of Object.entries(progs)) {
    const js = oracle(src)
    for (const optimize of levels(0, 2, 'speed', 'size')) {
      const m = jz(src, { optimize }).exports
      for (const n of [0, 1, 2.5, -3]) is(m.f(n), js.f(n), `${label}: f(${n}) at ${optimize}`)
    }
  }
})

test('interval proof: an arm a test rules out is not joined, of a stepped test and of a conditional', () => {
  // w is 300 to 303 where the test is asked, so the arm that stores 99999 never runs and the read
  // after it is inside its array of 304. A test that steps its name (`--w < 0`) was asked before
  // its step and left its arm standing; a conditional joined both arms whatever its test said.
  const src = (step) => `const buf = new Float64Array(304)
    export let fill = () => { for (let i = 0; i < 304; i++) buf[i] = i * 0.5 }
    export let f = (x) => { let w = (x & 3) + 300; ${step}; return buf[w] }`
  const steps = ['if (--w < 0) w = 99999', 'if (w-- <= 0) w = 99999', 'if ((w -= 2) < 0) w = 99999', 'w = w > 0 ? w - 1 : 99999', 'w = w < 0 ? 99999 : w - 3',
    // (an arm that can run is joined: the read is tested, and answers what the host answers past the array)
    'if (--w < 301) w = 99999', 'w = w > 301 ? w - 1 : 99999']
  for (const step of steps) {
    const js = oracle(src(step)), live = step.includes('301')
    for (const optimize of levels(0, 2, 'speed')) {
      const m = jz(src(step), { optimize }).exports
      m.fill(); js.fill()
      for (const x of [0, 1, 2, 3, 7]) is(m.f(x), js.f(x), `${step}: f(${x}) at ${optimize}`)
    }
    if (belowOpt(2) || onKernel()) continue
    const f = funcWat(compile(src(step), { wat: true, optimize: 2 }), 'f')
    is(/i(?:32|64)\.(?:lt|ge)_u/.test(f), live, `${step}: the read is ${live ? 'tested' : 'inside its array, no test'}`)
  }
})

// A run's length read out of a stream (a flag's repeats, a packed row's count) is a number of the element's width, or
// missing, and then the loop it counts runs no round: the cursor that loop steps moves on by no more than the width's
// most, no word's end is met, and the store its own loop's test bounds takes no other. A 32-bit count or a float's may
// carry the cursor past the word's end, below zero where it comes round: there both stores are tested.
test('interval proof: a count read out of a stream bounds the loop it counts', () => {
  const src = (type) => `export const f = (seed, at) => {
    const stream = new ${type}(256), out = new Uint8Array(97)
    for (let i = 0; i < 256; i++) stream[i] = Math.imul(i + seed, 40503) >>> 5
    let r = at, p = 0, h = 0
    while (p < 97) {
      out[p] = r
      p = p + 1 | 0
      let run = stream[r++]
      while (run > 0) { out[p] = run; p = p + 1 | 0; run-- }
    }
    for (let i = 0; i < 97; i++) h = Math.imul(h ^ out[i], 16777619)
    return h + p
  }`
  for (const [type, tests] of [['Uint8Array', 1], ['Int16Array', 1], ['Int32Array', 2], ['Uint32Array', 2], ['Float32Array', 2]]) {
    // (at level 0, where each access keeps the test its proof leaves it)
    if (!onKernel()) is(funcWat(compile(src(type), { wat: true, optimize: 0 }), 'f').match(/i32\.lt_u\s*\(local\.get [^()]*\)\s*\(i32\.const 97\)/g).length, tests, `${type}: the stores tested`)
    if (tests > 1) continue
    const js = oracle(src(type))
    // (a stream read past its end from the start, at its last element, and on from it)
    for (const optimize of levels(0, 2, 'size', 'speed')) {
      const m = jz(src(type), { optimize }).exports
      for (const at of [0, 60, 255, 1000, -5]) for (const seed of [1, 5]) is(m.f(seed, at), js.f(seed, at), `${type}: f(${seed}, ${at}) at ${optimize}`)
    }
  }
})

// What a name holds where a jump arrives is what it held where the jump left, but for what a finalizer on its
// way writes: at the end of the statement a `break` names, ahead of the step of the loop a `continue` names.
// The jump leaves with one value of `V`, the way past it with another, and an element is read there: a walk
// that hands on the wrong one leaves the read past the array unchecked, or reads the array for a missing element.
const jumps = () => {
  const HIT = (jump) => `if ((c = c * 5 + 7 & 63) % 3 === n) { V = 2; ${jump} }`, READ = 's = s * 3 + (a[V] ?? 50) | 0'
  const AROUND = {
    block: ['break o', body => `o: { ${body} }`],
    step: ['break o, continue o, break, continue', body => `o: for (let i = 0; i < 4; i++, V += 5) { ${READ}; ${body} }`],
    loop: ['break o, continue o, break, continue', body => `o: for (let i = 0; i++ < 4;) { ${READ}; ${body} }`],
    twice: ['break o, continue p', body => `p: for (let i = 0; i < 3; i++) { o: { ${body} } ${READ} }`],
  }
  const WITHIN = {
    statement: ['', hit => hit],
    loop: ['break, continue', hit => `for (let j = 0; j < 3; j++) { ${hit}; s++ }`],
    while: ['break', hit => `let j = 0; while (j < 3) { j++; ${hit}; V = 3 }`],
    loops: ['break q, continue q', hit => `q: for (let k = 0; k < 2; k++, V++) { for (let j = 0; j < 2; j++) { ${hit}; s++ } V = 3 }`],
    finalized: ['', hit => `try { ${hit} } finally { V = 90 }`],
    'finalized twice': ['', hit => `try { try { ${hit} } finally { s++ } } finally { set(90) }`],
    'a loop finalized': ['break', hit => `try { for (let j = 0; j < 3; j++) { ${hit}; s++ } } finally { V = V + 20 }`],
    'finalized in a loop': ['break, continue', hit => `for (let j = 0; j < 3; j++) { try { ${hit} } finally { V = 90 } V = 2 }`],
    handled: ['throw 1', hit => `try { ${hit}; set(2) } catch (e) { s += 7 }`],
  }
  // (a label no jump names is left off: a bare `break` leaves a loop under none)
  const labelled = (text, jump) => ['o', 'p', 'q'].reduce((s, l) => jump.endsWith(` ${l}`) ? s : s.replace(`${l}: `, ''), text)
  const out = []
  for (const [around, [outer, open]] of Object.entries(AROUND)) for (const [within, [inner, body]] of Object.entries(WITHIN))
    for (const jump of new Set([outer, inner].join(', ').split(', '))) for (const V of ['x', 'G']) if (jump)
      out.push({ name: `${V}: ${jump}, ${within} in ${around}`, args: [[0], [1], [2], [3]], src: `let G = 0
const set = (v) => { G = v }
export const f = (n) => { const a = new Int32Array([1, 2, 3, 4, 5, 6, 7]); let x = 0, s = 0, c = n; V = 1; ${labelled(open(body(HIT(jump)) + '; V = 1'), jump)}; ${READ}; return s }`.replaceAll('V', V) })
  return out
}
test('interval proof: a jump arrives with what held where it left, less what a finalizer on its way writes', () => {
  population('interval jumps', jumps(), { configs: levels(0, 2, 'size', 'speed'), own: ['G', 'set'], chunk: 40 })
})

test('interval proof: a statement under a label ends with the values its exits hold', () => {
  if (onKernel()) return
  const word = `let H = 0
export const f = (n) => { let k = 0, u = 0; B: { while (1) { if (u > 9) break B; k = k + 1 | 0; if (k === n) break; u = u + 1 | 0 } H = u } return k }
export const g = () => H`, read = `
export const f = (n) => { const a = new Int32Array(8); let x = 0; o: { x = 3; for (let j = 0; j < 9; j++) if (j === n) break o; x = 5 } return a[x] | 0 }`
  ok(/\(global \$H\s*\(mut i32\)/.test(compile(word, { wat: true, optimize: 2 })), 'a module variable written past a loop in the block holds a word')
  ok(!/i32\.(lt|ge)_u/.test(funcWat(compile(read, { wat: true, optimize: 2 }), 'f')), 'an element read past the block is known to be there')
})

// A closure may read a parameter before the body writes it: what it enters with is of its lifetime. Read off the body's
// writes alone, a text, a fraction or an object a closure converts was a whole number to it.
test('interval proof: a parameter a closure reads holds what it enters with', () => {
  const src = `let n = 0
    const times = (c, d) => { const w = (k) => c * k; let r = w(5); c = 0; if (d > 0) r += times([d], d - 1); return r }
    const less = (c, d) => { const w = (k) => c < k ? 1 : 2; let r = w(5); c = 0; if (d > 0) r += less(d > 1 ? '20' : '1', d - 1); return r }
    const whole = (c, d) => { const w = (k) => Math.floor(c) === c ? k : 2; let r = w(5); c = 0; if (d > 0) r += whole(c + 0.5, d - 1); return r }
    const word = (c) => { const w = (k) => (c | 0) + k; const r = w(5); c = 0; return r }
    export let f = (u) => [times([3], u), less('30', u), whole(u / 8, u), word({ valueOf() { n++; return u } }), n].join()`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const own = jz(src, { optimize }).exports, host = oracle(src)
    for (const u of [0, 3, 4]) is(own.f(u), host.f(u), `f(${u}) at ${optimize}`)
  }
})

// A test that failed leaves what each operand of its disjunction leaves, and one read through its name what the
// expression it names does, whichever way it came out.
test('interval proof: a disjunction that failed bounds what follows it, by its name or as written', () => {
  const A = 'const a = new Int32Array([3, 1, 4, 1, 5, 9, 2, 6]); j = j | 0;'
  for (const [label, body] of [
    ['a return ahead', 'if (j < 0 || j >= 8) return -1; return a[j]'],
    ['an else arm', 'let r = -1; if (j < 0 || j > 7) r = 50; else r = a[j]; return r'],
    ['a choice', 'return j < 0 || j > 7 ? 50 : a[j]'],
    ['a disjunction\'s own right side', 'return (j < 0 || j > 7 || a[j] > 3) ? 1 : 0'],
    ['a negation', 'if (!(j >= 0 && j < 8)) return -1; return a[j]'],
    ['a name', 'const out = j < 0 || j > 7; if (out) return -1; return a[j]'],
  ]) {
    const src = `export let f = (j) => { ${A} ${body} }`, host = oracle(src)
    for (const optimize of levels(0, 2, 'size', 'speed')) {
      const own = jz(src, { optimize }).exports
      for (const j of [0, 3, 7, 8, -1, 2147483647, -2147483648, 4294967296 + 2, 2.5, NaN]) is(own.f(j), host.f(j), `${label}: f(${j}) at ${optimize}`)
    }
    if (!onKernel()) ok(!hasCheckedTypedAccess(compile(src, { optimize: { level: 0, coalesceLocals: false }, wat: true })), `${label}: the read is known to be there`)
  }
})

// A fraction beside a literal reaches an index by rounding: the read hit, and the name is no integer.
test('interval proof: a read hit at a rounded sum says nothing of the name in it', () => {
  const src = 'export let f = (x) => { const a = new Float64Array([1, 2, 3, 4]); return 0 <= a[x + 1] ? x * 3 : -1 }', host = oracle(src)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const own = jz(src, { optimize }).exports
    for (const x of [1e-20, -1e-20, 0, -0, -1, 2, 3, 0.5]) is(own.f(x), host.f(x), `f(${x}) at ${optimize}`)
  }
})

// A cleanup runs at each jump out of its statement: what the arm the jump stands in holds its names to is not what
// they hold once the arm has written them.
test('interval proof: a cleanup at a jump reads its names as the arm left them', () => {
  const src = `export let f = (n) => { let i = n | 0, s = 0
    for (let k = 0; k < 2; k++) { try { if (i >= 0 && i < 10) { s += i; i = 2147483647; continue } s++ } finally { s += i + 1000 } }
    return s }
  export let g = (n) => { let i = n | 0, s = 0
    try { if (i > 0 && i < 10) { s += i * 2; i = i * 200000000; return s } } finally { s = i * 2; H = s }
    return s }
  let H = 0
  export let h = () => H`, host = oracle(src)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const own = jz(src, { optimize }).exports
    for (const n of [0, 5, 9, 10, -3, 2147483647]) { is(own.f(n), host.f(n), `f(${n}) at ${optimize}`); is(own.g(n), host.g(n), `g(${n}) at ${optimize}`); is(own.h(), host.h(), `what g(${n}) left at ${optimize}`) }
  }
})
