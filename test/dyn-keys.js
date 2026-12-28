// Dynamic-key dictionary semantics vs V8 (the lean-write/generic-read layout
// mismatch family). The load-bearing pin: a LOOP-BUILT dict (keys from array
// elements — qualifies the ephemeral write layout unless reads disqualify it)
// read with a missing key must be undefined, never a trap and never a garbage
// hit.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { f64ToI64 } from '../interop.js'
import parseWat from 'watr/parse'
import { walkAst } from '../src/ast.js'
import { onKernel, withBigintStrict, levels, belowOpt, onWasi, ownedLevels } from './_matrix.js'
import { oracle, funcWat, jz, jzWat, compile } from './util.js'

const run = (body) => jz('export let f = () => {' + body + '}', { jzify: true }).exports.f()

test('in: operands run left to right and primitive receivers reject before key conversion', () => {
  const source=`export function f(mode,stage){let trace=0;
    const values=[undefined,null,false,0,-0,NaN,Infinity,'abc',2n,Symbol('x'),{x:undefined},[],new Uint8Array(1),()=>0];
    const key={toString(){trace=trace*10+3;if(stage===3)throw 33;return 'x'}};
    function left(){trace=trace*10+1;if(stage===1)throw 11;return key}
    function right(){trace=trace*10+2;if(stage===2)throw 22;return values[mode]}
    try{return [left() in right(),trace]}catch(e){return [typeof e==='number'?e:e.name,trace]}}
    export function literal(mode){try{if(mode===0)return 'length' in 'abc';if(mode===1)return 'x' in 1;
      if(mode===2)return 'x' in null;if(mode===3)return 'x' in undefined;return 'x' in false}catch(e){return e.name}}
    export function effects(){let n=0;function get(){n++;return {x:1}}
      const answer='x' in get();return [answer,n]}
    export function nativeFields(missing){const a=missing?null:[],t=missing?undefined:new Float64Array(0);
      let ar,tr;try{ar='length' in a}catch(e){ar=e.name}try{tr='length' in t}catch(e){tr=e.name}
      const m=new Map(),s=new Set(),d=new DataView(new ArrayBuffer(0));
      return [ar,tr,'length' in m,'length' in s,'size' in m,'size' in s,'length' in d]}
    export function getter(){const o={get x(){throw 99}};return 'x' in o}
    export function capture(){let o={x:1};const key={toString(){o={y:2};return 'x'}};return [key in o,'x' in o]}`
  const expected=oracle(source)
  for(const optimize of levels(0,1,2,3,'size')){
    const actual=jz(source,{optimize}).exports
    for(const mode of [...Array.from({length:14},(_,i)=>i),10,10,0,10])
      for(const stage of [0,1,2,3])is(actual.f(mode,stage),expected.f(mode,stage),`${optimize}: mode ${mode}, stage ${stage}`)
    for(let mode=0;mode<5;mode++)is(actual.literal(mode),expected.literal(mode),`${optimize}: known primitive ${mode}`)
    is(actual.effects(),expected.effects(),`${optimize}: a constant membership answer retains receiver effects`)
    for(const missing of [false,true,false])is(actual.nativeFields(missing),expected.nativeFields(missing),`${optimize}: native field membership ${missing}`)
    is(actual.getter(),expected.getter(),`${optimize}: membership does not run the getter`)
    is(actual.capture(),expected.capture(),`${optimize}: key conversion cannot replace the captured receiver`)
  }
})

// Own-property presence takes its receiver through ToObject: a nullish one
// throws, a primitive answers for itself (a string its indices and length), as
// the `in` operator, which rejects every primitive, does not.
test('hasOwn: primitive receivers answer, nullish ones throw, the receiver runs first', () => {
  const source=`const values=[()=>'ab',()=>'',()=>7,()=>true,()=>null,()=>undefined,()=>({x:1,0:2}),()=>[5,6]]
    const keys=['x',0,'0',1,'length',2]
    export function own(vi,ki){try{return Object.hasOwn(values[vi](),keys[ki])}catch(e){return e.name}}
    export function method(vi,ki){const v=values[vi]();try{return v.hasOwnProperty(keys[ki])}catch(e){return e.name}}
    export function order(){let log='',o={a:1};const r=Object.hasOwn((log+='o',o),(log+='k',o=null,'a'));return log+r}
    export function nullish(){let log='';try{Object.hasOwn((log+='o',null),(log+='k','a'))}catch(e){log+=e.name}return log}
    export function destructure(){let r='';for(const k in {ab:1,'':2}){const [x,y]=k;r+=x+'|'+y+';'}return r}`
  const expected=oracle(source)
  for(const optimize of levels(0,2,3,'size')){
    const actual=jz(source,{optimize}).exports
    for(let vi=0;vi<8;vi++)for(let ki=0;ki<6;ki++){
      is(actual.own(vi,ki),expected.own(vi,ki),`${optimize}: Object.hasOwn ${vi} ${ki}`)
      if(vi!==4&&vi!==5)is(actual.method(vi,ki),expected.method(vi,ki),`${optimize}: hasOwnProperty ${vi} ${ki}`)
    }
    is(actual.order(),expected.order(),`${optimize}: the receiver is read before the key`)
    is(actual.nullish(),expected.nullish(),`${optimize}: a nullish receiver throws after both arguments`)
    is(actual.destructure(),expected.destructure(),`${optimize}: a string key destructures by code point`)
  }
})

test('dynamic string indices keep the complete property-key domain', () => {
  const src=`export function read(value,key){return value[key]}
    export function slice(value,key){return value.slice(1,-1)[key]}
    export function object(key){return read({'0':7,'1':9,'-1':11,'0.5':13},key)}
    export function bigKey(mode){return read('abc',[0n,1n,1234567n][mode])}`
  const expected=oracle(src)
  const keys=[-0,0,1,2,5,6,10,11,-1,.5,NaN,Infinity,-Infinity,
    2147483647,2147483648,4294967295,4294967296,9007199254740991,
    '0','1','-0','01','1.0','1e0','length','',null,undefined,false,true]
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize}).exports
    for(const value of ['', 'abc', 'abcdefghijk', 'a\u00e9\ud83d\ude00z', 'abc'])
      for(const key of keys) for(const name of ['read','slice'])
        is(actual[name](value,key),expected[name](value,key),`${name}, ${JSON.stringify(value)}, ${String(key)}, O${optimize}`)
    // The same runtime dispatcher must retain ordinary property lookup.
    for(const value of [7,-0,true,[3,5]])
      for(const key of [0,-0,1,-1,.5,NaN,'length'])
        is(actual.read(value,key),expected.read(value,key),`other receiver ${String(value)}, ${String(key)}, O${optimize}`)
    for(const key of [0,-0,1,-1,.5,NaN,'length'])
      is(actual.object(key),expected.object(key),`object receiver ${String(key)}, O${optimize}`)
    for(const mode of [0,0,1,2,0])is(actual.bigKey(mode),expected.bigKey(mode),`BigInt key ${mode}, O${optimize}`)
  }
})

// A key a site names reads through the prehashed lookup (module/collection.js
// __dyn_get_t_h), which holds no string-index arm: a named key that is a canonical
// index ('1') takes the run-time entry (__dyn_get_t), as a key known at run time
// does, and there reads the string's unit. Every receiver kind beside every key,
// named and at run time, of a proven receiver and of one the compiler cannot prove.
test('named and run-time keys over a string, an array, a typed array, an object and a closure', () => {
  const R = [`'ab'`, `[10, 20]`, `new Float64Array([1.5, 2.5])`, `{ 0: 'zero', 1: 'one', '01': 'zero-one', '-0': 'minus', length: 7 }`, `(a, b) => a`]
  const K = [`'1'`, `1`, `'01'`, `'-0'`, `'length'`, `'0'`, `'2'`, `-0`, `'b'`]
  // (the run-time keys are the program's own: a key the host passes to a parameter used as
  // no string arrives as a Number, README "Numeric export parameters")
  const keys = `['1', 1, '01', '-0', 'length', '0', -0, 0, 2, '2', 'b', 0.5, '1.0']`
  const reads = (v) => `[${K.map(k => `${v}[${k}]`).join(', ')}, ${v}[k], ${v}.length]`
  const src = `const rs = [${R.join(', ')}], ks = ${keys}
    ${R.map((r, i) => `export const own${i} = (j) => { const v = ${r}, k = ks[j]; return ${reads('v')} }`).join('\n')}
    export const any = (i, j) => { const v = rs[i], k = ks[j]; return ${reads('v')} }
    class C { constructor() { this['1'] = 'c1'; this['-0'] = 'm' } at() { return [this['1'], this['01'], this['-0'], this.length] } }
    export const cls = () => new C().at()`
  const want = oracle(src)
  for (const optimize of ownedLevels(false, true, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    // (a method's this['1'] is a named read of an index key, which takes the run-time entry)
    is(got.cls(), want.cls(), `O${optimize}, this['1'] in a method`)
    for (let j = 0; j < 13; j++) for (let i = 0; i < R.length; i++) {
      is(got[`own${i}`](j), want[`own${i}`](j), `O${optimize}, ${R[i]} by key ${j}, proven`)
      is(got.any(i, j), want.any(i, j), `O${optimize}, ${R[i]} by key ${j}, unproven`)
    }
  }
})

test('dynamic string indices preserve receiver, key effects and throwing coercion', () => {
  const src=`export function f(mode){let value='abcdefghijk',trace='';
    function base(){trace+='b';return value}
    function key(){trace+='k';value='changed';
      if(mode===0)return -0;
      if(mode===1)return 1234567;
      if(mode===2)return Symbol('index');
      return {toString(){trace+='s';if(mode===4)throw 'key';return '1'},valueOf(){trace+='v';return 0}}}
    try{return[base()[key()],trace,value]}catch(e){return[e,trace,value]}}
    export function nullish(){let calls=0;const key={toString(){calls++;return '0'}};
      try{return null[key]}catch(e){return [e.name,calls]}}`
  const expected=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize:{level:optimize,sourceInline:false}}).exports
    for(const mode of [0,0,1,2,3,4,0])is(actual.f(mode),expected.f(mode),`mode ${mode}, O${optimize}`)
    is(actual.nullish(),expected.nullish(),`nullish, O${optimize}`)
  }
})

test('dynamic string indices do not allocate decimal property keys', () => {
  const src=`export function f(s,key,n){let value;for(let i=0;i<n;i++)value=s[key];return value}`
  for(const optimize of levels(0,1,2,3,'size')) {
    const p=jz(src,{optimize:{level:optimize,arenaRewind:false}})
    // Raw entry avoids the host wrapper's release, so it cannot hide loop scratch.
    // Seven decimal digits exceed SSO; the former ToPropertyKey path kept 24 B/read.
    for(let round=0;round<2;round++) {
      p.memory.reset()
      const s=p.memory.String('abcdefghijk'),other=p.memory.String('xyz')
      for(const [value,key,n] of [[s,1234567,0],[s,1234567,1],[s,1234567,1000],
        [s,1234567,1000],[other,1234567,1000],[s,-0,1],[s,10,1],[s,11,1],[s,1234567,0]]) {
        const before=p.memory.used
        const result=p.memory.read(p.instance.exports.f(value,f64ToI64(key),n))
        is(result,n?(key===0?'a':key===10?'k':undefined):undefined,`result ${key}/${n}, reset ${round}, O${optimize}`)
        is(p.memory.used-before,0,`no key allocation ${key}/${n}, reset ${round}, O${optimize}`)
      }
    }
  }
})

test('dictionary literals: replacement and repeated declarations preserve retained identities', () => {
  const sources = [
    `const keys=['a','b','c','d','e','f'];let dict={};const saved=[];
      export function f(n){saved.push(dict);dict={};
        for(let i=0;i<n;i++)dict[keys[i]]=i+1;
        return [JSON.stringify(dict),Object.keys(dict),dict.a,saved.map(x=>JSON.stringify(x))]}`,
    `export function f(n){const saved=[];let dict={};
      for(let i=0;i<n;i++){saved.push(dict);dict={};dict['k'+i]=i+1}
      return [JSON.stringify(dict),saved.map(x=>JSON.stringify(x))]}`,
    `export function f(n){const saved=[];
      for(let i=0;i<n;i++){const dict={};dict['k'+i]=i+1;saved.push(dict)}
      return saved.map(x=>JSON.stringify(x))}`,
    `export function f(n){const saved=[];
      for(let i=0;i<n;i++){const dict={},key='k'+i;dict[key]=i+1;saved.push(()=>dict[key]|0)}
      return saved.map(read=>read())}`,
  ]
  for (const src of sources) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src), actual = jz(src, { optimize }).exports
    for (const n of [0,1,6,6,2,0,1])
      is(actual.f(n), expected.f(n), `O${optimize}, n=${n}, case ${sources.indexOf(src)}`)
  }
})

test('computed reads capture receiver before key effects and coercion', () => {
  for (const [first,next] of [['[3]','[7]'], ['new Float32Array([3])','new Float32Array([7])'],
    ['new Float64Array([3])','new Float64Array([7])'], ['"abc"','"xyz"'], ['{0:3}','{0:7}']]) {
    const src=`export function f(mode,missing){
      const first=${first},next=${next};let a=missing?undefined:first,trace=0;
      const change=()=>{trace=trace*10+2;a=next;return 0};
      const key={valueOf(){trace=trace*10+3;a=next;if(mode===5)throw new Error('key');return 0}};
      const accessor={get index(){trace=trace*10+4;a=next;return 0}};
      let value;
      try {
        if(mode===0)value=a[(trace=trace*10+1,a=next,0)];
        else if(mode===1)value=a[change()];
        else if(mode===2)value=a[key];
        else if(mode===3)value=a[accessor.index];
        else if(mode===6||mode===7){const fn=mode===6?change:null;value=a[fn?.()];}
        else value=a[(trace=trace*10+1,key)];
      } catch(e){return [e.name,trace,a===next,first[0]]}
      return [value,trace,a===next,first[0]];
    }`
    const js=oracle(src).f
    for(const optimize of levels(0,1,2,3,'size')) {
      const f=jz(src,{optimize}).exports.f
      for(const [mode,missing] of [[0,false],[0,false],[1,false],[2,false],[3,false],[4,false],[5,false],[6,false],[7,false],
        [0,true],[1,true],[2,true],[3,true],[4,true],[5,true],[6,true],[7,true],[0,false]])
        is(f(mode,missing),js(mode,missing), `${first}, mode=${mode}, missing=${missing}, O${optimize}`)
    }
  }
})

test('computed reads retain module receiver identity across a key call', () => {
  const src=`let a=[3];const next=[7];let calls=0;
    function key(){calls++;a=next;return 0}
    export function f(skip){a=[3];calls=0;const fn=skip?null:key;const value=a[fn?.()];return[value,a[0],calls]}`
  for(const optimize of levels(0,1,2,3,'size')) {
    const f=jz(src,{optimize:{level:optimize,sourceInline:false}}).exports.f
    for(const skip of [false,false,true,false])is(f(skip),skip?[undefined,3,0]:[3,7,1], `O${optimize}, skip=${skip}`)
  }
})

test('ordinary array Number keys require integrality independently of branch bounds', () => {
  const src=`export function read(k){k=+k;const a=[1,2];a[0.5]=7;
      if(k>=0&&k<2)return a[k];return -1}
    export function write(k){k=+k;const a=[1,2];
      if(k>=0&&k<2)a[k]=7;return [a[k],a[0],a[1],a.length]}`
  const expected=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize}).exports
    for(const key of [0.5,0.5,0,1,1.5,-1,2,NaN,-0,0.5])
      for(const name of ['read','write']) is(actual[name](key),expected[name](key),`${name} ${key}, O${optimize}`)
  }
})

test('ordinary array Number keys read own properties without truncation', () => {
  const src = `export function f(k){k=+k;const a=[{x:3}];
    a['-1']={y:4,x:7};a['1.5']=11n;a.NaN='saved';a.Infinity=true;
    a['-Infinity']=null;a['4294967295']=17;a['4294967296']=19;a['1e+21']=23;
    return [a[k],typeof a[k],a.length]}
    export function field(k){k=+k;const a=[{x:3}];a['-1']={y:4,x:7};return a[k].x}
    export function literal(){const a=[3];a['-1']=7;return a[-1]}`
  const expected = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const actual = jz(src, { optimize, sourceInline: false }).exports
    for (const key of [-1,-1,0,-0,1,1.5,NaN,Infinity,-Infinity,4294967295,4294967296,1e21,-1])
      is(actual.f(key), expected.f(key), `${key}, O${optimize}`)
    for (const key of [-1,-1,0,-0,-1]) is(actual.field(key),expected.field(key), `projection ${key}, O${optimize}`)
    is(actual.literal(),7,`literal negative, O${optimize}`)
  }
})

test('a Number key that is no index reads the props table only where the array has one', () => {
  // `list[list.length - 1] = v` may store the property "-1", so a read past a
  // findIndex miss keeps its property arm: an array whose props word is zero
  // answers undefined (module/array.js `__arr_prop`), one holding "-1" its value.
  const src = `const list = []
    export let add = (v) => { list.push({ v }); return list.length }
    export let last = (v) => { list[list.length - 1] = { v }; return list.length }
    export let find = (t) => { const i = list.findIndex(e => e.v > t); const e = list[i]; return e === undefined ? -1 : e.v }
    export let before = (t) => { const i = list.findIndex(e => e.v > t); const e = list[i - 1]; return e === undefined ? -1 : e.v }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const host = oracle(src), mod = jz(src, { optimize }).exports
    const both = (name, ...a) => is(mod[name](...a), host[name](...a), `${name}(${a}) at ${optimize}`)
    both('last', 9)                       // an empty list: the property "-1"
    for (const t of [0, 5, 10]) { both('find', t); both('before', t) }
    for (const v of [1, 4, 8]) both('add', v)
    for (const t of [0, 3, 5, 9]) { both('find', t); both('before', t) }
    if (!belowOpt(2) && optimize !== 'size') ok(compile(src, { optimize, wat: true }).includes('$__arr_prop'), `the props-word read at ${optimize}`)
  }
})

test('ordinary array Number keys write elements and named properties through aliases', () => {
  const src = `export function f(k,mode){k=+k;const a=[0,0,0],alias=a;
    const values=[7,'saved',9n,false,{x:13}],value=values[mode];
    const assigned=(a[k]=value);
    return [assigned,a[k],a[String(k)],alias[k],a.length,Object.keys(a).join(',')]}`
  const expected = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const actual = jz(src, { optimize }).exports.f
    for (const key of [0,-0,1,3,-1,-1.5,NaN,Infinity,-Infinity,4294967295,4294967296,1e21])
      for (const mode of [0,0,1,2,3,4,0])
        is(actual(key,mode),expected(key,mode), `${key}, mode=${mode}, O${optimize}`)
  }
})

test('ordinary array Number keys preserve reference and RHS order across relocation', () => {
  const src = `export function f(k){k=+k;let events=0;const original=[3];let target=original;
    function base(){events=events*10+1;return target}
    function key(){events=events*10+2;return k}
    function value(){events=events*10+3;target=[99];for(let i=0;i<80;i++)original.push(i);return 17}
    const assigned=(base()[key()]=value());
    return [assigned,original[k],target[0],original.length,events]}
    export function read(k){k=+k;let events=0;const a=[3];a[String(k)]=17;
      function key(){events++;for(let i=0;i<80;i++)a.push(i);return k}
      return [a[key()],events,a.length]}`
  const expected=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize,sourceInline:false}).exports
    for(const key of [-1,-1,0,1.5,NaN,4294967295,1e21,0])
      for(const name of ['f','read']) is(actual[name](key),expected[name](key),`${name} ${key}, O${optimize}`)
  }
})

test('ordinary array Number keys keep typed-array invalid-index conversions distinct', () => {
  const src=`function store(a,k,v){return a[k]=v}
    export function f(k,mode){k=+k;const a=mode?[0,0]:new Int32Array(2);let calls=0;
      const value={valueOf(){calls++;return 7}},assigned=store(a,k,value);
      return [assigned===value,a[k]===value,calls,typeof a[k],mode?0:a[0]]}`
  const expected=oracle(src).f
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize,sourceInline:false}).exports.f
    for(const key of [0,0,1,-1,1.5,NaN,Infinity,4294967295,0])
      for(const mode of [0,1,0]) is(actual(key,mode),expected(key,mode),`${key} mode=${mode}, O${optimize}`)
  }
})


test('ordinary array Number keys keep conditional record projections lazy', () => {
  const src=`export function f(k,flag){const a=[];a.push({x:1});const i=k|0,p=a[i];
    a[i]={x:flag?p.x:7};return [a[i].x,a.length]}`
  const expected=oracle(src).f
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize}).exports.f
    for(const key of [-1,-1,0,1,3,-1]) {
      is(actual(key,0),expected(key,0),`${key} no projection, O${optimize}`)
      if(key!==0) throws(()=>actual(key,1),TypeError,`${key} absent projection, O${optimize}`)
      else is(actual(key,1),expected(key,1),`existing projection, O${optimize}`)
      is(actual(0,0),expected(0,0),`reuse after ${key}, O${optimize}`)
    }
  }
})

test('ordinary array Number keys preserve fractional helper inputs inside integral endpoint hulls', () => {
  const src=`function get(a,k){return a[k].x}
    export function f(){const a=[{x:2},{x:3}];a[0.5]={y:1,x:7};
      return [get(a,0),get(a,0.5),get(a,1)]}`
  const expected=oracle(src).f()
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize,sourceInline:false}).exports.f
    is(actual(),expected,`O${optimize}`);is(actual(),expected,`repeat O${optimize}`)
  }
})

test('ordinary array Number keys keep conditional fixed-index appends on boxed cells', () => {
  for(const key of [0,1,3]) {
    const src=`export function f(flag){const a=[];a.push({x:1});const i=${key},p=a[i];
      a[i]={x:flag?p.x:7};return [a[i].x,a.length]}`
    const expected=oracle(src).f
    for(const optimize of levels(0,1,2,3,'size')) {
      const actual=jz(src,{optimize}).exports.f
      is(actual(0),expected(0),`${key} no projection, O${optimize}`)
      if(key) throws(()=>actual(1),TypeError,`${key} absent projection, O${optimize}`)
      else is(actual(1),expected(1),`existing projection, O${optimize}`)
      is(actual(0),expected(0),`reuse ${key}, O${optimize}`)
    }
  }
})

test('ordinary array Number keys do not turn optional or caught projections into presence', () => {
  for(const before of ['try{p.x}catch{}', 'const ignored=flag&&p.x',
    'const holder=flag?{a:[1]}:null;const ignored=holder?.a[p.x]']) {
    const src=`export function f(flag){const a=[];a.push({x:1});const i=1,p=a[i];
      ${before};a[i]={x:7};return [a[i].x,a.length]}`
    const expected=oracle(src).f
    for(const optimize of levels(0,1,2,3,'size')) {
      const actual=jz(src,{optimize}).exports.f
      is(actual(0),expected(0),`${before}, O${optimize}`)
      is(actual(0),expected(0),`repeat ${before}, O${optimize}`)
    }
  }
})

test('ordinary array Number keys preserve compound updates, deletion and key conversion order', () => {
  const src=`export function f(k){k=+k;const a=[0];a[String(k)]=3;
      const previous=a[k]++,current=(a[k]+=4),removed=delete a[k];
      return [previous,current,removed,a[k],a.length]}
    export function order(){let events='';const a=[],key={toString(){events+='k';return '-1'}};
      function value(){events+='v';return 7}a[key]=value();return [events,a[-1]]}`
  const expected=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const actual=jz(src,{optimize}).exports
    for(const key of [-1,-1,0,1.5,NaN,Infinity,-Infinity,4294967295,1e21,-1])
      is(actual.f(key),expected.f(key),`${key}, O${optimize}`)
    is(actual.order(),expected.order(),`conversion order O${optimize}`)
    is(actual.order(),expected.order(),`repeat conversion O${optimize}`)
  }
})

test('ordinary array Number keys preserve direct proved element loops', () => {
  for (const init of ['[]', '[1]', '[1,2,3,4]']) for(const optimize of levels(0,1,2,3,'size')) {
    const src=`export function f(){const a=${init};for(let i=0;i<a.length;i++)a[i]=i+1;return a[3]}`
    const {f}=jz(src,{optimize}).exports
    const expected=oracle(src).f()
    is(f(),expected,`${init} O${optimize}`);is(f(),expected,`repeat ${init} O${optimize}`)
    if(!onKernel()) {
      const body=funcWat(compile(src,{optimize,wat:true}),'f')
      ok(!/call \$__dyn_(?:get|set)/.test(body),`proved indices stay direct, O${optimize}`)
    }
  }
})

test('array property projections distinguish dynamic length from object elements', () => {
  const src = `function rows(){const a=[];a.push({x:3,y:4});a.push({x:5,y:6});return a}
    export function f(k){k=String(k);const a=rows();return a[k].x}
    export function captured(k){k=String(k);const a=rows(),p=a[k];return p.x}`
  const expected = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const actual = jz(src, { optimize }).exports
    for (const name of ['f', 'captured']) {
      for (const k of [0, 0, 1, '0', '1', 'length', 'length', 0])
        is(actual[name](k), expected[name](k), `${name} ${k}, O${optimize}`)
      for (const k of [2, -1, 'missing']) {
        throws(() => expected[name](k), TypeError, `Node missing ${k}`)
        throws(() => actual[name](k), TypeError, `${name} missing ${k}, O${optimize}`)
        is(actual[name]('0'), 3, `${name} recovers after ${k}, O${optimize}`)
      }
    }
  }
})

test('array property projections preserve own properties and JSON element shapes', () => {
  for (const init of [
    '[]', '[{x:3,y:4}]', '[{x:3,y:4},{x:5,y:6}]',
    `JSON.parse('[]')`, `JSON.parse('[{"x":3,"y":4},{"x":5,"y":6}]')`,
  ]) {
    const src = `export function f(k){k=String(k);const a=${init};
      a.owned={y:10,x:9};a.scalar=17;const p=a[k];return p.x}`
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const actual = jz(src, { optimize }).exports.f
      for (const k of ['length', 'length', 'owned', 'scalar', 'length', 'owned'])
        is(actual(k), expected(k), `${init} ${k}, O${optimize}`)
      for (const k of [0, '0', '1', 'missing']) {
        let value, missing = false
        try { value = expected(k) } catch (error) { missing = error instanceof TypeError }
        if (missing) throws(() => actual(k), TypeError, `${init} missing ${k}, O${optimize}`)
        else is(actual(k), value, `${init} ${k}, O${optimize}`)
        is(actual('owned'), 9, `${init} recovers after ${k}, O${optimize}`)
      }
    }
  }
})

test('array property projections preserve primitive receivers and property result kinds', () => {
  const src = `function field(value){return value.x}
    export function f(k){k=String(k);const a=[17,true,19n,'text',{x:23}];
      const p=a[k];return [field(p),typeof p]}
    export function length(k){k=String(k);const a=['text',''];return a[k].length}`
  const expected = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const actual = jz(src, { optimize, sourceInline: false }).exports
    for (const k of [0, '0', '1', '2', '3', '4', 'length', 'length', '4', '0'])
      is(actual.f(k), expected.f(k), `${k}, O${optimize}`)
    for (const k of [0, 0, '1', 'length', '0'])
      is(actual.length(k), expected.length(k), `length ${k}, O${optimize}`)
  }
})

test('array property projections retain named properties behind nullable numeric keys', () => {
  for (const value of ['7', '{y:4,x:9}']) {
    const src = `function key(flag){if(flag===1)return 0;if(flag===2)return null}
      export function f(flag){const a=[{x:3}];a.undefined=${value};a.null=true;return a[key(flag)].x}`
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const actual = jz(src, { optimize, sourceInline: false }).exports.f
      for (const flag of [0, 0, 1, 2, 1, 0])
        is(actual(flag), expected(flag), `${value} flag=${flag}, O${optimize}`)
    }
  }
})

test('nullable numeric key writes invalidate named array and object property projections', () => {
  for (const init of ['[{x:3}]', "{'0':{x:3}}"]) {
    const src = `function key(flag){if(flag===1)return 0;if(flag===2)return null}
      export function f(flag){const a=${init};a.undefined={x:9};a.null={x:11};
        a[key(flag)]=7;return [a[0].x,a.undefined.x,a.null.x]}`
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const actual = jz(src, { optimize, sourceInline: false }).exports.f
      for (const flag of [0, 0, 1, 2, 1, 0])
        is(actual(flag), expected(flag), `${init} flag=${flag}, O${optimize}`)
    }
  }
})

test('array property projections preserve BigInt fields across distinct element and own layouts', () => {
  const src = `export function f(k){k=String(k);const a=[{x:7n}];
    a.owned={y:4,x:9n};const p=a[k];return p.x}`
  const expected = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const actual = jz(src, { optimize }).exports.f
    for (const k of [0, 0, 'owned', 'length', 'owned', '0'])
      is(actual(k), expected(k), `${k}, O${optimize}`)
  }
})

test('dictionary writes preserve key coercion order, assigned values and growing aliases', () => {
  for (const value of ['7', "'saved'", '9221120237041090577n']) {
    const src = `export function f(){
      let events=0,p={};const alias=p
      const key={toString(){events=events*10+2;return 'length'}}
      const value=()=>{events=events*10+1;return ${value}}
      const assigned=p[key]=value()
      for(let i=0;i<80;i++)p['item'+i]=i
      p.last=${value}
      return [assigned,p.length,alias.length,p.last,alias.last,events,Object.keys(alias).length,alias.item79]
    }`
    const want = oracle(src).f()
    for (const optimize of levels(0, 1, 2, 3)) {
      const { f } = jz(src, { optimize }).exports
      is(f(), want, `${value}, O${optimize}`)
      is(f(), want, `repeat ${value}, O${optimize}`)
    }
  }
})

test('array length writes through literal, computed and coercing keys resize every alias', () => {
  for (const optimize of levels(0, 1, 2, 3)) {
    for (const key of ["'length'", 'key', "({toString(){calls++;return key}})"]) {
      const src = `export function f(n,key){
        const a=[2,3],b=a;let calls=0;const before=a[0];
        const assigned=(b[${key}]=n);
        return [before+a[0],a.length,b.length,a[2],assigned,calls]
      }`
      const want = oracle(src).f, got = jz(src, { optimize }).exports.f
      for (const n of [0,1,4,40,0]) is(got(n,'length'),want(n,'length'), `O${optimize}, ${key}, ${n}`)
    }
  }
})

test('array length assignment preserves the value and validates both numeric conversions', () => {
  for (const optimize of levels(0, 1, 2, 3)) for (const access of ['a.length', "a['length']", 'a[key]']) {
    const src = `export function f(v,key){const a=[4,5,6];try {const result=(${access}=v);return [a.length,result===v,a[0],a[2]]}catch(e){return [e.name,a.length,a[0],a[2]]}}`
    const got = jz(src, { optimize }).exports.f, want = oracle(src).f
    for (const v of [0,-0,1,4,'2','',null,true,false,-1,1.5,NaN,Infinity,undefined])
      is(got(v,'length'), want(v,'length'), `${access}, ${String(v)}, O${optimize}`)
    const effects = `export function f(first,second,key){const a=[4,5,6];let calls=0;const v={valueOf(){return ++calls===1?first:second}};try{const result=(${access}=v);return [a.length,calls,result===v]}catch(e){return [e.name,calls,a.length]}}`
    const actual = jz(effects, { optimize }).exports.f, expected = oracle(effects).f
    for (const [first, second] of [[2,2],[4294967298,2],[1,2],[2,1],[NaN,0]])
      is(actual(first,second,'length'), expected(first,second,'length'), `${access} conversions ${first}/${second}, O${optimize}`)
  }
})

test('runtime keys read collection size after growth, deletion and clearing', () => {
  for (const ctor of ['Map', 'Set']) for (const optimize of ownedLevels(0, 2, 'speed')) {
    const put = ctor === 'Map' ? 'm.set(i,i)' : 'm.add(i)'
    const src = `export function f(k,n){const m=new ${ctor}();const empty=m[k];for(let i=0;i<n;i++)${put};
      const grown=m[k];m.delete(0);const removed=m[k];const present=k in m;m.clear();return empty+':'+grown+':'+removed+':'+m[k]+':'+present}`
    const f = jz(src, { optimize }).exports.f
    is(f('size', 0), '0:0:0:0:true', `${ctor} empty`)
    is(f('size', 40), '0:40:39:0:true', `${ctor} forwarded storage`)
    is(f('missing', 1), 'undefined:undefined:undefined:undefined:false', 'missing key')
    is(f('size', 1), '0:1:0:0:true', 'repeated instance')
  }
})

test('property dispatch preserves key effects, misses and array relocation', () => {
  const src = `export function f(mode,kind){
    const a=[3,5],d={};d['0']=7;const o=mode?d:a;o.label='owned';let calls=0;
    const key={toString(){calls++;if(kind===2)throw 29;
      if(kind===1){if(!mode)for(let i=0;i<40;i++)a.push(i);o[0]=11;return '0'}
      return kind===3?'absent':'label'}};
    try{return [o[key],calls,o[0]]}catch(e){return [e,calls,o[0]]}}
  `
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const kind of [0, 1, 2, 3])
      for (const mode of [0, 0, 1, 0]) is(f(mode, kind), expected(mode, kind), `O${optimize}, ${mode}/${kind}`)
  }
})

test('typed BigInt keys and updates retain identity without BigInt literals', () => {
  // `key = '' + key`: the export boundary is numeric for a parameter used only
  // as a typed-array index (README, "Host boundary"); a program that wants the
  // host's property keys takes them as strings, JS's own ToPropertyKey.
  const src = `export function f(key,k) {
    key = '' + key
    const a=new BigInt64Array(3),d=new DataView(a.buffer)
    if(k){d.setUint32(8,1,true);d.setUint32(20,2146959362,true)}
    a.label='named'
    const old=a[key],items=[]
    items.push(old);items.unshift(a[1])
    return [typeof old,old,items,typeof a.length,a.length]
  }
  export function step(key) {
    key = '' + key
    const a=new BigInt64Array(2)
    const before=a[key]++,after=--a[key]
    return [before,after,a[key]]
  }`
  const js = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const [key,k] of [[0,0],[0,0],['1',1],['2',1],['length',0],['label',0],[3,0],[0,0]])
      is(wasm.f(key,k), js.f(key,k), `O${optimize}, key ${key}/${k}`)
    for (const key of [0,'1',0]) is(wasm.step(key), js.step(key), `O${optimize}, update ${key}`)
  }
})

test('typed-array property keys preserve named values and canonical numeric indexing', () => {
  const src = `export function f(key, value) {
    key = '' + key
    const a = new Int32Array([9, 11])
    const assigned = a[key] = value
    return [assigned, a[key], a['label'], a[0], a[1], a.length]
  }`
  const expected = oracle(src).f
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const key of ['label', '0', '01', '-0', '-1', '1.5', 'NaN', 'Infinity', '1e0', '', 'é', 'a\0b',
      '1.0', '+1', ' 1', '2147483647', '9007199254740993',
      null, undefined, false, 0, -0, -2, 1, 1.5, NaN, Infinity, 'label'])
      for (const value of [4294967294, 1.5, 'text', '17', true])
        is(f(key, value), expected(key, value), `O${optimize}: ${String(key)}, ${String(value)}`)
  }
})

// The export boundary (README, "Host boundary"): a parameter used only as a
// typed-array index takes an f64 slot, so the host's key converts as `+key` and
// the typed array validates that numeric index.
test('exported typed-array index parameters take the numeric boundary; internal string keys keep property semantics', () => {
  for (const exports of [
    `export function get(key) { return a[key] }
     export function mixed(key) { return a[key] + (key | 0) }`,
    `export const get = key => a[key];
     export const mixed = key => a[key] + (key | 0);`
  ]) {
    const src = `const a = new Float64Array([3, 5]); ${exports}`
    const ref = new Float64Array([3, 5])
    const at = key => ref[+key]
    const expected = { get: at, mixed: (key) => at(key) + (key | 0) }
    for (const optimize of levels(0, 2, 3, 'size')) {
      const wasm = jz(src, { optimize }).exports
      for (const name of ['get', 'mixed'])
        for (const key of ['length', 'byteLength', 'byteOffset', 0, '1', '', 'length\0', 'length'])
          is(wasm[name](key), expected[name](key), `O${optimize}: ${name}(${key})`)
    }
  }
  const internal = `const a = new Float64Array([3, 5]);
    function get(key) { return a[key] }
    export function props() { return [get('length'), get('byteLength'), get('byteOffset'), get('1'), get(''), get('length\\0')] }`
  for (const optimize of levels(0, 2, 3, 'size'))
    is(jz(internal, { optimize }).exports.props(), [2, 16, 0, 5, undefined, undefined], `O${optimize}: string keys through an internal helper`)
})

test('exported typed-array stores take the numeric boundary for key and value; internal named keys stay properties', () => {
  const src = `const a = new Float64Array([3, 5]);
    export function put(key, value) { a[key] = value; }
    export function get(key) { return a[key]; }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports, ref = new Float64Array([3, 5])
    const at = key => ref[+key]
    for (const [key, value] of [['note', 'text'], ['note', undefined], ['01', 9], [0, '11'], ['1', 13], ['', false]]) {
      wasm.put(key, value)
      ref[+key] = +value
      for (const key of ['note', '01', 0, 1, '', 'length'])
        is(wasm.get(key), at(key), `O${optimize}: stored ${key}`)
    }
  }
  const internal = `const a = new Float64Array([3, 5]);
    function put(key, value) { a[key] = value }
    function get(key) { return a[key] }
    export function probe() { put('note', 'text'); put('01', 9); put('1', 13); return [get('note'), get('01'), get('1'), get('0'), get('length')] }`
  for (const optimize of levels(0, 2, 3, 'size'))
    // '01' is not a canonical numeric string: an ordinary property on the typed array, like 'note'.
    is(jz(internal, { optimize }).exports.probe(), ['text', 9, 13, 3, 2], `O${optimize}: named keys through internal helpers`)
})

test('typed-array named slots survive aliases, views, deletion and reuse', () => {
  const src = `const base = new Int32Array([3, 5, 7]);
    const view = base.subarray(1); const empty = new Int32Array(0);
    export function f(key, mode) {
      const a = mode ? view : empty, alias = a;
      a[key] = { n: 4294967294 };
      const first = alias[key].n;
      alias[key] = undefined;
      const present = key in a;
      delete a[key];
      const absent = !(key in alias);
      alias[key] = 7n;
      return [first, present, absent, a[key], base[0], base[1], base[2]];
    }
    export function missing() {
      const a = new Int32Array(1); a.undefined = 'missing';
      const b = new Int32Array(0); const index = b[0];
      return [a[b[0]], a[index]];
    }`
  const expected = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const mode of [0, 1, 1, 0])
      for (const key of ['label', '01', 'é', undefined, null, false, 'label'])
        is(wasm.f(key, mode), expected.f(key, mode), `O${optimize}: view=${mode}, ${key}`)
    is(wasm.missing(), ['missing', 'missing'], 'missing typed index retains its named key through a local')
  }
})

test('proven integer index locals retain element dispatch after nullable summaries', () => {
  const src = `export function f() {
    const indices = new Int32Array([0, 1, 2]), values = new Int32Array(3);
    for (let i = 0; i < indices.length; i++) { const k = indices[i]; values[k] = (values[k] + 1) | 0 }
    return values[2];
  }`
  for (const optimize of ownedLevels(2, 'size')) {
    is(jz(src, { optimize }).exports.f(), 1)
    ok(!compile(src, { optimize, wat: true }).includes('(func $__dyn_get'), 'present integer keys need no property runtime')
  }
})

test('typed-array dynamic reads retain BigInt and Number arithmetic domains', () => {
  const src = `export function f(key) {
    key = '' + key
    const a = new BigInt64Array([9221120245631025152n]);
    a.note = '4'; a.zero = 0;
    return [a[key], a[key] - a[key], -a[key], ~a[key]];
  }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const key of [0, '0', 1, 'note', 'zero', undefined, null, 'absent'])
      is(f(key), expected(key), `O${optimize}: ${String(key)}`)
  }
})

test('typed-array missing numeric keys need no named-property lookup on closed arrays', () => {
  const src = `export function f() {
    const a = new Int32Array([17]), b = new Int32Array(0);
    const key = b[0];
    return [a[b[0]], a[key]];
  }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    is(jz(src, { optimize }).exports.f(), [undefined, undefined])
    ok(!compile(src, { optimize, wat: true }).includes('(func $__dyn_get'), 'existing index presence checks suffice')
  }
})

test('typed-array reads parse indices without the numeric string-conversion runtime', () => {
  const src = `function make() { return new Float64Array([1.5, 2.5, 3.5]) }
    export function f(key) { key = '' + key; const a = make(); return a[key] }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const key of [0, '0', '2', '3', '01', '-0', '-1', '1.5', '1e0', 'NaN', 'Infinity',
      '2147483647', '2147483648', '9007199254740993', 'length', 'byteLength', 'byteOffset', '', null, undefined])
      is(f(key), expected(key), `O${optimize}: ${String(key)}`)
    const wat = compile(src, { optimize, wat: true })
    ok(!wat.includes('$__typed_key_idx') && !wat.includes('$__to_num'), 'reads need only an integer-index parser')
  }
})

test('typed-array string keys share checked reads and preserve presence', () => {
  for (const ctor of ['Float64Array', 'BigInt64Array']) {
    const values = ctor === 'Float64Array' ? '3, NaN' : '9221120245631025152n, -1n'
    const src = `const base = new ${ctor}([${values}]);
      const views = [base, new ${ctor}(0), base.subarray(1)];
      export function f(key, mode) { const a = views[mode]; return [a[key], key in a] }`
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const mode of [0, 0, 1, 2, 0])
        for (const key of ['0', '0', '1', '2', '-0', '-1', '01', '0\0', '2147483647',
          '2147483648', '4294967294', 'length', '', '0'])
          is(f(key, mode), expected(key, mode), `${ctor}, O${optimize}: ${mode}/${key}`)
    }
    const wat = compile(src, { optimize: { level: 2, watr: false }, wat: true })
    const read = funcWat(wat, '__dyn_get_t_h'), has = funcWat(wat, '__dyn_get_t_hm')
    ok(read.includes('call $__typed_idx'), 'value lookup delegates to the checked element reader')
    is((read.match(/call \$__len\b/g) || []).length, 0, 'value lookup does not repeat the bounds check')
    is((has.match(/call \$__len\b/g) || []).length, 1, 'presence still checks the element bounds')
  }
})

test('computed typed-array accessors follow own properties on owned, empty and view receivers', () => {
  const src = `const base = new Float64Array([3, 5, 7]);
    const views = [base, base.subarray(1), new Float64Array(0), new DataView(base.buffer, 8, 8),
      base.subarray(base.length), new DataView(base.buffer, base.byteLength, 0)];
    export function read(key, mode) { const a = views[mode]; return [a[key], key in a] }
    export function shadow(key, mode) {
      const a = views[mode], inherited = a[key];
      Object.defineProperty(a, key, { value: 99, configurable: true, writable: true });
      const own = a[key];
      Object.defineProperty(a, key, { value: undefined, configurable: true, writable: true });
      const value = a[key], present = key in a;
      delete a[key];
      return [inherited, own, value, present, a[key], key in a];
    }`
  const expected = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const mode of [0, 0, 1, 2, 3, 4, 5, 0])
      for (const key of ['length', 'byteLength', 'byteOffset', 'length\0', 'byteLength\0']) {
        is(wasm.read(key, mode), expected.read(key, mode), `O${optimize}: ${key}, receiver=${mode}`)
        is(wasm.shadow(key, mode), expected.shadow(key, mode), `O${optimize}: shadow/delete ${key}, receiver=${mode}`)
      }
  }
})

test('typed payload provenance preserves missing receivers through locals and aliases', () => {
  const src = `export function read(which, key) {
      key = '' + key
      const xs = [new Float64Array([7])]; const a = xs[which], alias = a;
      return alias[key];
    }
    export function value(which) {
      const xs = [new Float64Array([7])]; const a = xs[which]; return a;
    }
    export function hole(which, key) {
      key = '' + key
      const xs = new Array(2); xs[0] = new Float64Array([7]); const a = xs[which]; return a[key];
    }
    export function effects(which, key) {
      key = '' + key
      let calls = 0; const xs = [new Float64Array([7])];
      try { const a = xs[which]; a[(calls++, key)]; }
      catch (e) { return [calls, e.name]; }
      return [calls, 'ok'];
    }`
  const expected = oracle(src)
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const which of [0, 0, 1, -1, 0]) {
      is(wasm.value(which), expected.value(which), `O${optimize}: value ${which}`)
      for (const key of [0, '0', -1, '-1', 'length', 'absent']) {
        is(wasm.effects(which, key), expected.effects(which, key), `O${optimize}: key effects ${which}, ${key}`)
        for (const name of ['read', 'hole']) {
          if (which !== 0) throws(() => wasm[name](which, key), TypeError, `O${optimize}: ${name}(${which}, ${key})`)
          else is(wasm[name](which, key), expected[name](which, key), `O${optimize}: ${name}(${which}, ${key})`)
        }
      }
    }
  }
})

test('direct nullable receivers preserve values, holes and field/index failures', () => {
  for (const [value, access] of [['{ x: 7 }', '.x'], ['{ length: 7 }', '.length'],
    ['new Float64Array([7])', '[0]'], ['new Float64Array([7])', '.length'],
    ['new BigInt64Array([7n])', '[0]']]) {
    const src = `export function read(i) {
      const xs = [${value}, null, undefined]; const a = xs[i], alias = a;
      return alias${access};
    }
    export function hole(i) {
      const xs = new Array(2); xs[0] = ${value}; const a = xs[i]; return a${access};
    }
    export function value(i) { const xs = [${value}]; const a = xs[i]; return a; }`
    const expected = oracle(src)
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const wasm = jz(src, { optimize }).exports
      for (const i of [0, 0, 1, 2, 3, -1, 0]) {
        is(wasm.value(i), expected.value(i), `O${optimize}: ${value}, value(${i})`)
        for (const name of ['read', 'hole']) {
          if (i === 0) is(wasm[name](i), expected[name](i), `O${optimize}: ${value}${access}`)
          else throws(() => wasm[name](i), TypeError, `O${optimize}: ${value}${access}, ${name}(${i})`)
        }
      }
    }
  }
})

test('nullable index guards retain the receiver and defer object-key conversion', () => {
  const src = `export function f(empty) {
    let events = 0, a = empty ? undefined : new Float64Array([7]);
    const key = { toString() { events = events * 10 + 3; return '0'; } };
    try {
      const result = a[(events = events * 10 + 1, a = new Float64Array([9]), events = events * 10 + 2, key)];
      return [result, events];
    } catch (e) { return [e.name, events]; }
  }`
  const expected = oracle(src).f
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const empty of [0, 0, 1, 1, 0]) is(f(empty), expected(empty), `O${optimize}: empty=${empty}`)
  }
})

test('nullable typed stores preserve assignment values and reject missing receivers', () => {
  for (const ctor of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array']) {
    const big = ctor.startsWith('Big'), initial = big ? '3n' : '3', value = big ? '7n' : '7'
    const src = `export function f(which, key) {
      const base = new ${ctor}([${initial}, ${initial}]);
      const xs = [base, new ${ctor}(0), null, undefined, base.subarray(1)];
      const a = xs[which], index = key | 0;
      try { const assigned = (a[index] = ${value}); return [assigned, a[0], base[0], base[1]]; }
      catch (e) { return e.name; }
    }
    export function direct(which) {
      const a = [new ${ctor}([${initial}])][which];
      try { const assigned = (a[0] = ${value}); return [assigned, a[0]]; }
      catch (e) { return e.name; }
    }
    export function store(which) {
      const xs = [new ${ctor}([${initial}])], a = xs[which];
      a[0] = ${value}; return a[0];
    }`
    const expected = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const { f, direct, store } = jz(src, { optimize }).exports
      const directExpected = oracle(src).direct
      for (const which of [0, 0, 1, -1, 0])
        is(direct(which), directExpected(which), `O${optimize}: ${ctor}, direct receiver=${which}`)
      is(store(0), big ? 7n : 7, `O${optimize}: ${ctor}, known constructor`)
      throws(() => store(1), TypeError, `O${optimize}: ${ctor}, absent receiver`)
      is(store(0), big ? 7n : 7, `O${optimize}: ${ctor}, reuse after throw`)
      for (const which of [0, 0, 1, 2, 3, 4, 5, -1, 0])
        for (const key of [0, 1, 2, -1, 0])
          is(f(which, key), expected(which, key), `O${optimize}: ${ctor}, receiver=${which}, index=${key}`)
    }
  }
})

test('nullable typed stores capture the reference and evaluate RHS before rejecting it', () => {
  const src = `export function f(which, fail) {
    const original = new Float64Array([3]), replacement = new Float64Array([5]);
    let a = [original, null, undefined][which], events = 0;
    function rhs() { events = events * 10 + 2; if (fail) throw new RangeError('rhs'); return 7; }
    try {
      const assigned = a[(events = events * 10 + 1, a = replacement, 0)] = rhs();
      return [assigned, events, original[0], replacement[0]];
    } catch (e) { return [e.name, events, original[0], replacement[0]]; }
  }`
  const expected = oracle(src).f
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const which of [0, 0, 1, 2, 3, -1, 0])
      for (const fail of [0, 1, 0]) is(f(which, fail), expected(which, fail), `O${optimize}: ${which}, throw=${fail}`)
  }
})

test('runtime typed stores reject a missing receiver before value coercion', () => {
  for (const ctor of ['Float64Array', 'Float32Array', 'Uint8Array']) {
    const src = `export function f(which) {
      let events = 0; const a = [new ${ctor}([3]), new ${ctor}(0), null, undefined][which];
      function rhs() { events = events * 10 + 2; return { valueOf() { events = events * 10 + 3; return 7; } }; }
      try { a[(events = events * 10 + 1, 0)] = rhs(); return [events, a[0]]; }
      catch (e) { return [events, e.name]; }
    }`
    const expected = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const which of [0, 0, 1, 2, 3, 4, -1, 0]) is(f(which), expected(which), `O${optimize}: ${ctor}, receiver=${which}`)
    }
  }
})

test('nullable BigInt fields retain raw and boxed payloads through catch and optional reads', () => {
  for (const value of ['0n', '7n', '-7n', '9223372036854775807n', '-9223372036854775808n',
    '0x7ff8000200000000n', '0x7ffa800000000008n']) {
    for (const written of ['', `item.x = ${value};`]) {
      const src = `export function f(i) {
        const item = { x: ${value} }; ${written} const a = [item][i];
        try { const alias = a; return [a.x, alias['x'], a?.x]; } catch (e) { return e.name; }
      }
      export function direct(i) { const a = [{ x: ${value} }][i]; try { return a.x; } catch (e) { return e.name; } }
      export function expression(i) { try { return ([{ x: ${value} }][i]).x; } catch (e) { return e.name; } }
      export function optional(i) { const a = [{ x: ${value} }][i]; return a?.x; }`
      const expected = oracle(src)
      for (const optimize of ownedLevels(0, 2, 3, 'size')) {
        const wasm = jz(src, { optimize }).exports
        for (const name of ['f', 'direct', 'expression', 'optional'])
          for (const i of [0, 0, 1, -1, 0]) is(wasm[name](i), expected[name](i), `O${optimize}: ${name}, ${value}, i=${i}, write=${!!written}`)
      }
    }
  }
})

test('dynamic typed assignment results keep their tagged BigInt carrier', () => {
  const src = `export function f(i, key) {
    key = '' + key
    const a = [new BigInt64Array([3n])][i];
    try { const assigned = (a[key] = 7n); return [assigned, a[0]]; } catch (e) { return e.name; }
  }`
  const expected = oracle(src).f
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const i of [0, 0, 1, -1, 0])
      for (const key of [0, 1, -1, '0', 'label', '1.5']) is(f(i, key), expected(i, key), `O${optimize}: i=${i}, key=${key}`)
  }
})

test('expression field stores retain schema carriers and the original receiver', () => {
  for (const value of ['8n', '-9223372036854775808n', '0x7ffa800000000008n']) {
    const src = `export function direct(i) {
      const xs = [{ x: 7n }]; xs[0].x = ${value}; const a = xs[i];
      try { return a.x; } catch (e) { return e.name; }
    }
    export function effects(i) {
      let events = 0; const original = { x: 7n }, replacement = { x: 9n };
      const xs = [original, null, undefined];
      function rhs() { events++; xs[0] = replacement; return ${value}; }
      try { const assigned = (xs[i].x = rhs()); return [assigned, original.x, replacement.x, events]; }
      catch (e) { return [e.name, original.x, replacement.x, events]; }
    }
    export function bracket(i) {
      const xs = [{ x: 7n }]; xs[0]['x'] = ${value};
      try { return xs[i]['x']; } catch (e) { return e.name; }
    }`
    const expected = oracle(src)
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const wasm = jz(src, { optimize }).exports
      for (const name of ['direct', 'effects', 'bracket'])
        for (const i of [0, 0, 1, 2, 3, -1, 0]) is(wasm[name](i), expected[name](i), `O${optimize}: ${name}, ${value}, i=${i}`)
    }
  }
})

test('nullable typed reads keep missing elements distinct from numeric conversion', () => {
  for (const ctor of ['Float64Array', 'BigInt64Array']) {
    const src = `export function f(i, k) {
      const xs = [new ${ctor}([${ctor === 'BigInt64Array' ? '7n' : '7'}])]; const a = xs[i];
      return [a[0], a[-1], a[k]${ctor === 'Float64Array' ? ', a[k] - a[k]' : ''}];
    }`
    const expected = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const k of [0, 1, -1, 0]) {
        is(f(0, k), expected(0, k), `O${optimize}: ${ctor}, k=${k}`)
        throws(() => f(1, k), TypeError, `O${optimize}: ${ctor}, absent receiver`)
      }
    }
  }
})

test('nullable compound references throw before key coercion and the RHS', () => {
  const src = `export function f(empty) {
    let events = 0; const a = empty ? undefined : new Float64Array([7]);
    const key = { toString() { events = events * 10 + 2; return '0'; } };
    try {
      a[(events = events * 10 + 1, key)] += (events = events * 10 + 3, 2);
      return [events, a[0]];
    } catch (e) { return [events, e.name]; }
  }`
  // GetValue stores the converted key in the Reference (ECMA-262 6.2.5.5).
  // Node 25 converts it twice; test/to-primitive.js pins this divergence too.
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const empty of [0, 0, 1, 1, 0])
      is(f(empty), empty ? [1, 'TypeError'] : [123, 9], `O${optimize}: empty=${empty}`)
  }
})

test('compound writes retain the converted key through PutValue', () => {
  for (const op of ['+= 2', '++']) {
    const src = `export function f() {
      let calls = 0; const o = { x: 7, y: 100 };
      const key = { toString() { return ++calls === 1 ? 'x' : 'y'; } };
      const result = o[key] ${op}; return [result, o.x, o.y, calls];
    }`
    const expected = oracle(src.replace('const result = o[key]', 'const prop = String(key); const result = o[prop]')).f
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      is(f(), expected(), `O${optimize}: ${op}`)
      is(f(), expected(), `O${optimize}: repeated ${op}`)
    }
  }
})

test('nullable receiver unions preserve non-number assignment keys', () => {
  for (const key of ['true', "({ toString() { return '0'; } })"]) {
    const src = `export function f(empty) {
      const a = empty ? undefined : new Float64Array([7]);
      try { const assigned = a[${key}] = 9; return [assigned, a[${key}], a[0]]; }
      catch (e) { return e.name; }
    }`
    const expected = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const empty of [0, 0, 1, 1, 0]) is(f(empty), expected(empty), `O${optimize}: ${key}, empty=${empty}`)
    }
  }
})

test('loop versioning does not inspect absent buffers on zero-work calls', () => {
  const src = `let p;
    export function init() { p = new Float64Array([2, 3, 4]); }
    export function sum(n) { let s = 0; for (let i = 0; i < n; i++) s += p[i]; return s; }
    export function nested(n) {
      let s = 0; for (let j = 0; j < n; j++) for (let i = 0; i < p.length; i++) s += p[i]; return s;
    }`
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports, expected = oracle(src)
    for (const name of ['sum', 'nested']) {
      for (const n of [0, 0, -1, 1, 0]) {
        if (n > 0) throws(() => wasm[name](n), TypeError, `O${optimize}: ${name} before init`)
        else is(wasm[name](n), expected[name](n), `O${optimize}: ${name} zero work`)
      }
    }
    wasm.init(); expected.init()
    for (const name of ['sum', 'nested']) for (const n of [0, 1, 3, 0, 3])
      is(wasm[name](n), expected[name](n), `O${optimize}: ${name} after init`)
  }
})

test('loop receiver presence does not prove unrelated index bounds', () => {
  const src = `let a;
    export function init() { a = new Float64Array([2, 3, 4, 5]); }
    export function sum(n, k) {
      let s = 0; for (let i = 0; i < n; i++) { s += a[i & 3]; s += a[k]; } return s;
    }`
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports, expected = oracle(src)
    is(wasm.sum(0, 100), 0)
    throws(() => wasm.sum(1, 0), TypeError)
    is(wasm.sum(0, 0), 0)
    wasm.init(); expected.init()
    for (const k of [0, 0, 3, 4, -1, 100, 0])
      is(wasm.sum(4, k), expected.sum(4, k), `O${optimize}: index ${k}`)
  }
})

test('loop guards reject buffer replacement through helper calls', () => {
  for (const replacement of ['undefined', 'null', 'new Float64Array([7])']) {
    const src = `let a;
      export function init() { a = new Float64Array([2, 3, 4, 5]); }
      function change(k) { if (k) a = ${replacement}; else a = new Float64Array(2); }
      function forward(k) { change(k); }
      export function sum(n) {
        let s = 0; for (let i = 0; i < n; i++) {
          s += a[i & 3]; if (i === 0) forward(1); s += a[(i + 1) & 3];
        } return s;
      }`
    for (const optimize of ownedLevels(0, 2, 3, 'size', { level: 2, sourceInline: false }, { level: 3, sourceInline: false })) {
      const wasm = jz(src, { optimize }).exports, expected = oracle(src)
      for (let run = 0; run < 2; run++) {
        is(wasm.sum(0), 0)
        wasm.init(); expected.init()
        if (replacement.startsWith('new')) is(wasm.sum(2), expected.sum(2))
        else throws(() => wasm.sum(2), TypeError, `${JSON.stringify(optimize)}: ${replacement}`)
        is(wasm.sum(0), 0)
      }
    }
  }
})

test('loop guards account for Math argument coercion and captured receivers', () => {
  const sources = [
    `let a; export function init() { a = new Float64Array([2, 3, 4, 5]); }
     export function sum(n) {
       const k = { valueOf() { a = undefined; return 0; } };
       let s = 0; for (let i = 0; i < n; i++) { s += a[i & 3]; Math.abs(k); s += a[(i + 1) & 3]; } return s;
     }`,
    `export function init() {}
     export function sum(n) {
       let a = new Float64Array([2, 3, 4, 5]); const clear = () => { a = undefined; };
       let s = 0; for (let i = 0; i < n; i++) { s += a[i & 3]; clear(); s += a[(i + 1) & 3]; } return s;
     }`,
  ]
  for (const src of sources) for (const optimize of ownedLevels(0, 2, 3, 'size', { level: 3, sourceInline: false })) {
    const wasm = jz(src, { optimize }).exports
    for (let run = 0; run < 2; run++) {
      wasm.init(); is(wasm.sum(0), 0)
      throws(() => wasm.sum(1), TypeError, JSON.stringify(optimize))
    }
  }
})

test('loop guards include helper defaults and loop-header writes', () => {
  for (const loop of [
    'for (let i = 0; i < n; i++) { s += a[i]; forward(); s += a[i + 1]; }',
    'for (let i = 0; i < n; i++, change()) s += a[i];',
    'for (let i = 0; i < n && (i === 0 || change()); i++) s += a[i];',
  ]) {
    const src = `let a;
      export function init() { a = new Float64Array([2, 3, 4, 5]); }
      function change() { a = undefined; return true; }
      function forward(k = change()) { return k; }
      export function sum(n) { let s = 0; ${loop} return s; }`
    for (const optimize of ownedLevels(0, 2, 3, { level: 3, sourceInline: false })) {
      const wasm = jz(src, { optimize }).exports
      is(wasm.sum(0), 0)
      wasm.init(); throws(() => wasm.sum(2), TypeError)
      is(wasm.sum(0), 0)
    }
  }
})

test('loop guards reject changes to bounds, offsets and duplicate cursor steps', () => {
  const sources = [
    `let off = 0; function move() { off = 10; }
     export function sum(n) {
       off = 0; const a = new Float64Array([2, 3, 4, 5]); let s = 0;
       for (let i = 0; i < n; i++) { s += a[i + off]; move(); } return s;
     }`,
    ...['limit', 'limit + 1'].map(bound => `let limit = 0; function move() { limit = 5; }
     export function sum(n) {
       limit = n; const a = new Float64Array([2, 3, 4]); let s = 0;
       for (let i = 0; i < ${bound}; i++) { s += a[i]; move(); } return s;
     }`),
    `export function sum(n) {
       const a = new Float64Array([2, 3, 4]); let s = 0;
       for (let i = 0, k = 0; i < n; i++, k += 1, k += 1) s += a[k]; return s;
     }`,
  ]
  for (const src of sources) for (const optimize of ownedLevels(0, 2, 3, { level: 2, sourceInline: false }, { level: 3, sourceInline: false })) {
    const wasm = jz(src, { optimize }).exports, expected = oracle(src)
    for (const n of [0, 0, 1, 2, 3, 0]) is(wasm.sum(n), expected.sum(n), JSON.stringify(optimize))
  }
})

// A compaction reads its cursor before advancing it: the last round reads
// out[k0 + K*(rounds - 1)], and an output sized for every round takes the fast
// arm.
test('cursor guards take the exact extent of a read before the round\'s advance', () => {
  const pre = `export function run(n) { const a = new Float64Array(n), out = new Float64Array(n); for (let i = 0; i < n; i++) a[i] = i * 2;
    let k = 0; for (let i = 0; i < n; i++) { if (a[i] === 4) continue; out[k] = a[i]; k++ } return k * 1000 + out[0] + out[n - 1] }`
  const post = `export function run(n) { const a = new Float64Array(n), out = new Float64Array(n + 1); for (let i = 0; i < n; i++) a[i] = i * 2;
    let k = 0; for (let i = 0; i < n; i++) { if (a[i] === 4) continue; k++; out[k] = a[i] } return k * 1000 + out[1] + out[n] }`
  for (const src of [pre, post]) for (const optimize of ownedLevels(0, 2, 3)) {
    const wasm = jz(src, { optimize }).exports, expected = oracle(src)
    for (const n of [0, 1, 3, 8, 8, 3.5, -0, 0, 1]) is(wasm.run(n), expected.run(n), `${optimize} n=${n}`)
  }
  if (!onKernel()) {
    // (no local coalescing: a bound temporary read by name holds the bound alone)
    const guard = src => funcWat(compile(src, { optimize: { level: 'speed', watr: false, coalesceLocals: false }, wat: true }), 'run')
    // Copy propagation may separate the bound/cursor definitions from the comparison. Check the actual extent,
    // not adjacency of their temporary tees.
    const readsCursor = v => { const t = JSON.stringify(v); return t.includes('["local.get","$k"]') || /\["local\.get","\$k[^"]*int\d+"\]/.test(t) }
    // the cursor's snapshot, or its word read in place where the guard tests its sign no more
    const isCursor = t => t?.[0] === 'local.get' && /tvm\d+$/.test(t[1]) || t?.[0] === 'i64.extend_i32_s' && readsCursor(t)
    for (const [src, advance] of [[pre, 0], [post, 1]]) {
      const ir = parseWat(guard(src)), definitions = new Map(), extents = []
      walkAst(ir, { enter: n => {
        if ((n[0] === 'local.set' || n[0] === 'local.tee') && /(?:tvq|tvm|tvt|bound)\d+$/.test(n[1])) {
          const values = definitions.get(n[1]) || []; values.push(n[2]); definitions.set(n[1], values)
        }
        if (n[0] === 'i64.lt_s' && n[1]?.[0] === 'i64.add' && [n[1][1], n[1][2]].some(isCursor)) extents.push(n[1])
      } })
      ok(extents.length > 0, 'the cursor has a hoisted extent guard')
      // The rounds term, through the temporaries' definitions, is `ceil(n)` plus
      // a constant: the completed rounds (`ceil(n) - 1`) plus the advance.
      const offset = (t) => {
        if (t?.[0] === 'i64.const' || t?.[0] === 'i32.const') return Number(t[1])
        // (a bound local may be written at several places, each `ceil(n)` or the array's length for it)
        if (t?.[0] === 'local.get') { const defs = (definitions.get(t[1]) || []).map(offset); return defs.length && defs.every(d => d === defs[0]) ? defs[0] : NaN }
        if (t?.[0] === 'local.tee') return offset(t[2])
        if (t?.[0] === 'i64.add' || t?.[0] === 'i32.add') return offset(t[1]) + offset(t[2])
        if (t?.[0] === 'i64.sub' || t?.[0] === 'i32.sub') return offset(t[1]) - offset(t[2])
        if (t?.[0] === 'i64.extend_i32_s' || t?.[0] === 'i32.wrap_i64') return offset(t[1])
        if (t?.[0] === 'i32.shr_s' && Number(t[2]?.[1]) === 0) return offset(t[1])
        // (`ceil(n)`, or the mirror the add takes where n outlives its rounding, `1.5·2^52 - floor(-n)`:
        // optimize/to-int32.js `rounded`)
        return /"f64\.ceil"|"f64\.floor",\["f64\.neg"/.test(JSON.stringify(t)) || /i32\.(load|shr_u)/.test(t?.[0]) ? 0 : NaN
      }
      for (const extent of extents) {
        const cursorFirst = isCursor(extent[1])
        const cursor = cursorFirst ? extent[1] : extent[2], rounds = cursorFirst ? extent[2] : extent[1]
        is(offset(rounds), advance - 1, advance ? 'a read after the advance: one round more' : 'a read before the advance: the rounds gone by (ceil(n) - 1)')
        const cursorDefs = cursor[0] === 'local.get' ? definitions.get(cursor[1]) || [] : [cursor]
        ok(cursorDefs.length > 0 && cursorDefs.every(readsCursor), 'the extent starts at the original cursor')
      }
    }
  }
})

// A cursor stepped by a stride the loop holds (`p += w`, a record's channel count)
// advances K + m·w a round: the guard holds w whole and non-negative and the
// extent entry + (K + m·w)·rounds within the receiver (the reads' checks: test/integral-loops.js).
test('cursor guards take a stride the loop holds', () => {
  const src = `export const frames = (src, o, n) => { const a = src instanceof Uint8Array ? src : new Uint8Array(src); const w = o.w; let p = o.p, s = 0; for (let i = 0; i < n; i++) { s += a[p] + a[p + 2]; p += w } return s + p }
    export const skip = (src, o, n) => { const a = src instanceof Float64Array ? src : new Float64Array(src); const w = o.w; let p = o.p, s = 0; for (let i = 0; i < n; i++) { if (a[p] > 9) p += w; else p++; s += a[p] } return s + p }
    export const wrap = (a, w, n) => { let p = 0, s = 0; for (let i = 0; i < n; i++) { s += a[p]; p = (p + w) | 0 } return s }`
  const host = oracle(src)
  const u8 = new Uint8Array(40).map((_, i) => i * 7 % 23), f64 = new Float64Array(40).map((_, i) => i * 1.5)
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const w of [0, 1, 3, -1, 0.5, 1e10, 2147483647, 2147483648, -2147483648, NaN, Infinity]) for (const n of [0, 1, 5, 20]) {
      if (!onWasi()) for (const p of [0, 1, -1, 0.5, 39, 1e10, NaN]) {   // wasi: js-object arg
        is(m.frames(u8, { w, p }, n), host.frames(u8, { w, p }, n), `O${optimize}: frames by ${w} from ${p}, ${n}`)
        is(m.skip(f64, { w, p }, n), host.skip(f64, { w, p }, n), `O${optimize}: skip by ${w} from ${p}, ${n}`)
      }
      for (const a of [u8, f64]) is(m.wrap(a, w, n), host.wrap(a, w, n), `O${optimize}: wrap by ${w}, ${n}`)
    }
  }
})

test('cursor guards require an existing local whose writes stay in the body budget', () => {
  const sources = [
    ...['let', 'const'].map(decl => `function scan(a, indices, n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        let t = 0;
        while (t < 2) { ${decl} c = indices[t]; s += a[c]; t++; }
      }
      return s;
    }
    export function run(n, last) {
      return scan(new Float64Array([7]), new Int32Array([0, last]), n);
    }`),
    `function scan(a, n) {
      let c = 0, s = 0;
      for (let i = 0; i < n && (c += 2) > 0; i++) s += a[c];
      return s;
    }
    export function run(n, last) { return scan(new Float64Array([7, 11, last]), n); }`,
    `let c = 0;
    function move() { c += 2; }
    function scan(a, n) {
      c = 0; let s = 0;
      for (let i = 0; i < n; i++) { move(); s += a[c]; }
      return s;
    }
    export function run(n, last) { return scan(new Float64Array([7, 11, last]), n); }`,
    `function scan(a, n) {
      let c = 0, s = 0;
      const move = () => { c += 2; };
      for (let i = 0; i < n; i++) { move(); s += a[c]; }
      return s;
    }
    export function run(n, last) { return scan(new Float64Array([7, 11, last]), n); }`,
  ]
  for (const src of sources) {
    const expected = oracle(src).run
    for (const optimize of levels(0, 2, 3, 'size', { level: 3, sourceInline: false })) {
      const { run } = jz(src, { optimize }).exports
      for (const [n, last] of [[0, 3], [1, 0], [1, 0], [1, 3], [2, -1], [3, 9], [0, 0]])
        is(run(n, last), expected(n, last), `O${JSON.stringify(optimize)}: ${n}/${last}`)
    }
  }
})

test('cached typed loads preserve absence separately from numeric arithmetic', () => {
  const src = `export function f(n) {
    const a = new Float64Array(n), value = a[0];
    return [value, value - value, value + 1];
  }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const n of [0, 0, 1, 0, 1]) is(f(n), expected(n), `O${optimize}: n=${n}`)
  }
})

test('numeric local storage publishes the converted value kind', () => {
  const src = `export function f(n, positive) {
    const a = new Uint8Array(n);
    let r = 0, x = 7;
    if (positive) { const d = a[r++]; x = positive ? x + d : x - d }
    return x;
  }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const n of [0, 1]) for (const positive of [0, 1])
      is(f(n, positive), expected(n, positive), `O${optimize}: n=${n}, positive=${positive}`)
    ok(!compile(src, { optimize, wat: true }).includes('(func $__str_concat'), 'numeric storage cannot concatenate')
  }
})

test('load reuse separates numeric conversion from raw typed-element identity', () => {
  for (const [ctor, values] of [['Float64Array', '2, 3'], ['BigInt64Array', '2n, 3n']]) {
    // Global receivers enter the load census before emission; the former
    // local-array fixture passed even when source load reuse was broken.
    const src = `const a = new ${ctor}([${values}]);
    export function f(i) {
      i |= 0;
      const first = a[i], difference = a[i] - a[i], last = a[i];
      const neg = -a[i], bits = ~a[i];
      let sum; sum = a[i] + a[i];
      return [first, difference, last, neg, bits, sum];
    }`
    const expected = oracle(src).f
    for (const optimize of [...levels(0, 2, 3, 'size'), { level: 3, loadCSE: false }]) {
      const { f } = jz(src, { optimize }).exports
      for (const i of [2, 2, 0, 1, -1, 2, 0]) is(f(i), expected(i), `${ctor}, O${optimize}: i=${i}`)
    }
    if (ctor === 'Float64Array') {
      // valueNumber off: the WAT-level pass reuses these loads too, and the pin is the compile-level pass's own.
      const loads = loadCSE => (compile(src, { optimize: { level: 3, loadCSE, valueNumber: false }, wat: true }).match(/f64\.load/g) || []).length
      ok(loads(true) < loads(false), 'the regression exercises load reuse')
    }
  }
})

test('typed-array named slots can refer back to the receiver', () => {
  const src = `export function f() {
    const a = new Int32Array([9]); a.self = a;
    a.box = { inner: a }; a.box.inner.note = 17;
    return [a.self.note, a.self[0]];
  }`
  for (const optimize of levels(0, 2, 3, 'size'))
    is(jz(src, { optimize }).exports.f(), [17, 9])
})

test('typed-array numeric string membership works without element reads or writes', () => {
  const src = `export function f(key) { const a = new Int32Array(2); return key in a }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const key of ['0', '1', '2', '-0', '01', 'NaN', '', 0, 2, undefined])
      is(f(key), expected(key), `O${optimize}: ${key}`)
  }
})

test('typed-array dynamic index stores respect empty and nonempty view boundaries', () => {
  const src = `export function f(key, end) {
    key = '' + key
    const base = new Int32Array([3, 5, 7]); const a = base.subarray(1, end);
    a[key] = 17;
    return [base[0], base[1], base[2], a.length];
  }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const end of [1, 2])
      for (const key of [-2, -1, 0, 1, 2, '-2', '-1', '0', '1', '2', '1.5', 'NaN', 'label'])
        is(f(key, end), expected(key, end), `O${optimize}: ${key}, end=${end}`)
  }
})

test('typed-array invalid numeric keys still convert the RHS; named keys do not', () => {
  const src = `export function f(key) {
    key = '' + key
    const a = new BigInt64Array(1);
    try { a[key] = 4; return a[key] } catch (e) { return e.name }
  }
  export function g(key) {
    key = '' + key
    const a = new Int32Array(1);
    try { a[key] = 4n; return a[key] } catch (e) { return e.name }
  }`
  const expected = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const key of ['label', '01', '0', '-0', '-2', 'NaN', 0, -2, 1.5, Infinity])
      for (const name of ['f', 'g']) is(wasm[name](key), expected[name](key), `O${optimize}: ${name}(${key})`)
  }
})

test('polymorphic indexed stores convert before bounds and preserve assignment values', () => {
  const src = `export function f(kind, n, value) {
    const a = kind ? new Int32Array(n) : [];
    const result = a[0] = value;
    return [result, a[0], a.length];
  }
  export function g(kind, n) {
    const a = kind ? new Int32Array(n) : [];
    try { a[0] = 7n; return a[0] } catch (e) { return e.name }
  }`
  const expected = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    const scalar = jz(src.slice(0, src.indexOf('export function g')), { optimize }).exports
    for (const kind of [0, 1]) for (const n of [0, 1]) {
      for (const value of ['17', true, null, undefined, 4294967294]) {
        is(wasm.f(kind, n, value), expected.f(kind, n, value), `O${optimize}: kind=${kind}, n=${n}, value=${value}`)
        is(scalar.f(kind, n, value), expected.f(kind, n, value), `O${optimize}: same conversion without BigInt support`)
      }
      is(wasm.g(kind, n), expected.g(kind, n), `O${optimize}: kind=${kind}, n=${n}, BigInt`)
    }
  }
})

test('typed stores retain a global receiver across direct and called RHS writes', () => {
  const src = `let a;
    function replace() { a = new Int32Array([7, 9]); return 11 }
    export function f(called) {
      a = new Int32Array([3, 5]); const original = a;
      if (called) a[0] = replace();
      else a[0] = (a = new Int32Array([7, 9]), 11);
      return [original[0], original[1], a[0], a[1]];
    }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const called of [0, 0, 1, 0, 1]) is(f(called), expected(called), `O${optimize}: called=${called}`)
  }
})

test('typed-array dynamic stores preserve the reference before RHS effects', () => {
  const src = `export function f(key) {
    let a = new Int32Array([3, 5]); const original = a;
    a[key] = (a = new Int32Array([7, 9]), key = 'label', 11);
    return [original[0], original[1], original.label, a[0], a[1], a.label];
  }
  export function g(key) {
    const a = new Int32Array([3, 5]); let calls = 0;
    function rhs() { calls++; key = 'label'; return 13; }
    a[key] = rhs();
    return [a[0], a[1], a.label, calls];
  }
  export function h(key) {
    let a = new Int32Array([3, 5]); const original = a;
    a[(a = new Int32Array([7, 9]), key)] = 11;
    return [original[0], original[1], original.label, a[0], a[1], a.label];
  }`
  const expected = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const key of [0, 1, 'label', '01', undefined])
      for (const name of ['f', 'g', 'h']) is(wasm[name](key), expected[name](key), `O${optimize}: ${name}(${key})`)
  }
})

// A parameter the body writes a string to is a variable a string reaches, whether the
// write is read or not: the export boundary keeps the host's value there at every level,
// where the write went to a binding of its own (prepare/split-bindings.js) and, unread,
// was dropped.
test('typed-array dynamic stores through a parameter written with a string keep the host key', () => {
  const src = `export function g(key) { const a = new Int32Array([3, 5]); const t = key; key = 'label'; a[t] = 13; return [a[0], a[1], a.label] }
  export function h(key) { const a = new Int32Array([3, 5]); a[key] = 13; key = 'label'; return [a[0], a[1], a.label, key] }`
  const expected = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const key of [0, 1, 'label', '01', undefined])
      for (const name of ['g', 'h']) is(wasm[name](key), expected[name](key), `O${optimize}: ${name}(${key})`)
  }
})

test('schema lookup preserves content equality and slot lifetime for every key form', () => {
  const fields = { '': 1, a: 2, abcdef: 3, abcdefg: 4, é: 5, '😀': 6, 'a\0b': 7, secondLong: 8 }
  const src = `export function f(k, json) {
    if (typeof k === 'number') k = ['abcdefg', 'secondLong', 'absentLong'][k];
    const o = json ? JSON.parse(json) : ${JSON.stringify(fields)};
    let s = '' + o[k] + ':' + (k in o);
    o[k] = undefined; s += '|' + o[k] + ':' + (k in o);
    delete o[k]; s += '|' + o[k] + ':' + (k in o);
    o[k] = 9; return s + '|' + o[k] + ':' + (k in o) + '|' + Object.keys(o).length;
  }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const json of ['', '{}', JSON.stringify(fields)])
      for (const key of [...Object.keys(fields), 'absent', 'abcdefX', 'abcdeg', '', 0, 1, 2]) {
        is(f(key, json), expected(key, json), `${optimize}: ${JSON.stringify(key)} on ${json || 'static schema'}`)
        is(f(key, json), expected(key, json), 'repeated call retains equality and presence')
      }
  }
})

test('Map value analysis follows aliases and calls without leaking between compiles', () => {
  for (const value of ['7', '"seven"', '7n']) {
    const src = `const m = new Map(); const alias = m;
      const put = (target, value) => target.set('x', value);
      export const f = n => { if (n) put(alias, ${value}); else m.delete('x'); return m.get('x') }`
    const js = oracle(src).f
    for (const optimize of levels(0, 2, 3)) {
      const f = jz(src, {optimize}).exports.f
      for (const n of [0, 1, 1, 0, 1]) is(f(n), js(n), `${value}: O${optimize}, n=${n}`)
    }
  }
})

test('static global initializers retain schemas at the host boundary', () => {
  for (const value of ['{a:7,b:undefined,c:null}', '{inner:{value:7}}', '[{value:7}]']) {
    const expected = Function(`return ${value}`)()
    for (const optimize of ownedLevels(0, 1, 'fast', {level:2,watr:false}, 2, 3)) {
      const f = jz(`const o = ${value}; export const f = () => o`, {optimize}).exports.f
      is(f(), expected, `${JSON.stringify(optimize)}: ${value}`)
      is(f(), expected, 'the hoisted value remains decodable on repeated calls')
    }
  }
})

test('dyn-keys: deletion invalidates static presence and enumeration through aliases', () => {
  for (const rewrite of ['', 'alias.a = undefined;', 'alias.a = 9;']) {
    const src = `const o = {a:1,b:2}; const alias = o; let k = 'a';
      delete o[k]; ${rewrite} let keys = ''; for (const p in o) keys += p;
      return ['a' in o, Object.hasOwn(o, 'a'), Object.keys(o).length,
        Object.values(o).length, Object.entries(o).length, keys.includes('a'), o.a]`
    const expected = Function(src)()
    for (const optimize of levels(0, 2, 3)) {
      const f = jz('export let f = () => {' + src + '}', {optimize}).exports.f
      is(f(), expected, `O${optimize}: ${rewrite || 'deleted'}`)
      is(f(), expected, 'a fresh invocation does not inherit object mutations')
    }
  }
})

test('dyn-keys: direct-write dict, present + missing keys', () => {
  is(run(`const d = {}; d['a'] = 1; return d['a']`), 1)
  is(run(`const d = {}; d['a'] = 1; return d['zz'] === undefined ? 1 : 0`), 1)
  is(run(`const d = {}; d['a'] = 1; return d['undefined'] === undefined ? 1 : 0`), 1)
})

test('dyn-keys: loop-built dict (element-sourced keys) — the trap class', () => {
  is(run(`const d = {}; const ks = ['a','b']; for (let i = 0; i < ks.length; i++) d[ks[i]] = i; return d['zz'] === undefined ? 1 : 0`), 1)
  is(run(`const d = {}; const ks = ['a','b']; for (let i = 0; i < ks.length; i++) d[ks[i]] = i; return d['b']`), 1)
  is(run(`const d = {}; const ks = ['if','for','while','x','y','(','{',':']; for (let i = 0; i < ks.length; i++) d[ks[i]] = i + 1; return (d['undefined'] === undefined ? 10 : 20) + (d['('] === 6 ? 1 : 2)`), 11)
})

test('dyn-keys: histogram RMW stays lean-eligible (the fused read is not a plain read)', () => {
  is(run(`const d = {}; const ks = ['a','b','a']; for (let i = 0; i < ks.length; i++) d[ks[i]] = (d[ks[i]] | 0) + 1; return (d['a'] | 0) * 10 + (d['b'] | 0)`), 21)
})

test('dictionary slot updates hash every string representation after key normalization', () => {
  const keys = `['', '0', 'a', 'abcdef', 'abcdefg', 'Ā🙂', 'long heap ' + n, ('prefix-tail-' + n).slice(7)]`
  for (const mode of ['fixed', 'growing', 'escaping']) {
    const src = `function count(keys,n){const d={};for(let i=0;i<n;i++){
      ${mode === 'growing' ? "keys.push('new-' + i);" : ''}
      const k=keys[i%keys.length];d[k]=(d[k]|0)+1
    }${mode === 'escaping' ? 'return d' : 'let s=0;for(let j=0;j<keys.length;j++)s=(Math.imul(s,31)+(d[keys[j]]|0))|0;return s'}}
    export function f(n){return count(${keys},n)}`
    const probe = mode === 'fixed' ? '__hash_slot_eph_fixed' : mode === 'growing' ? '__hash_slot_eph' : '__hash_slot'
    ok(new RegExp(`call \\$${probe}\\s`).test(compile(src, { wat: true, optimize: { level: 'speed', watr: false } })), `${mode}: exercises its slot probe`)
    const expected = oracle(src).f
    for (const optimize of levels(0, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const n of [0, 1, 1, 17, 80, 0, 3]) is(f(n), expected(n), `${mode}, O${optimize}, n=${n}`)
    }
  }
})

test('dyn-keys: NaN never aliases element zero; undefined keeps its named key', () => {
  // Neither key can use element zero. A missing NaN property reads undefined;
  // an undefined key finds the named property when it exists.
  is(run(`const a = [11, 22]; const k = 0/0; return a[k]`), undefined)
  is(run(`const d = {}; d['undefined'] = 7; const u = [, 1][0]; return d[u]`), 7)
})

test('dyn-keys: ToPropertyKey for atom keys (the prec[undefined] class)', () => {
  // V8 truth 2112: prec[undefined] reads key "undefined" — never index 0.
  is(run(`const prec = {}
    const keys = ['if', 'for', 'while', 'x', 'y', '(', '{', ':']
    for (let i = 0; i < keys.length; i++) prec[keys[i]] = i + 1
    const hole = [, 'k']
    const u = hole[0]
    return (prec[u] <= 5 ? 1000 : 2000) + (prec['('] === 6 ? 100 : 200) + (prec[u] === undefined ? 10 : 20) + (prec['nope'] <= 5 ? 1 : 2)`), 2112)
  is(run(`const d = {}; d['null'] = 8; return d[null]`), 8)
  // Dynamic booleans use ToPropertyKey just like static boolean keys.
  is(run(`const d = {}; d['true'] = 9; return d[true]`), 9)
  is(run(`const d = {}; d['true'] = 9; return d[true] === undefined ? 1 : 0`), 0)
  is(jz(`export let f = (b) => { const d = {}; d['true'] = 9; return d[b > 0] === undefined ? 1 : 0 }`).exports.f(1), 0)
})

// dyn-prop KEYING on a NUMERIC (non-string) key against an OBJECT receiver whose
// static type is fully unknown — repro A + sweep siblings, ledger 2026-07-29.
// `j` is a PARAMETER and `o`/`nums` are MODULE-LEVEL globals throughout (not
// jzify'd/wrapped locals) — load-bearing: a local `nums` can let `nums[j]`'s
// element kind get proven NUMBER, which exercises the SAME now-fixed
// receiver-kind guard rather than a different code path.
test('dyn-keys: numeric key on an unknown-type OBJECT receiver resolves through dyn-props', () => {
  // repro A: numeric key sourced from an array read (key kind unproven at the
  // outer `o[...]` site — is_str_key dispatch survives), receiver `o` has no
  // static val type (empty `{}`, literal-key-only writes).
  is(jz(`const o = {}; o['1'] = 9
    let nums = []; nums.push(1)
    export let f = (j) => o[nums[j]] | 0`).exports.f(0), 9)
  // WRITE-side sibling: a numeric key WRITE on the same shape (o[nums[j]]=v)
  // must land where the matching literal-key READ finds it.
  is(jz(`const o = {}
    let nums = []; nums.push(1)
    export let f = (j) => { o[nums[j]] = 5; return o['1'] | 0 }`).exports.f(0), 5)
  // `delete` sibling: same ToPropertyKey normalization on the removal path.
  is(jz(`const o = {}; o['1'] = 9
    let nums = []; nums.push(1)
    export let f = (j) => { delete o[nums[j]]; return o['1'] === undefined ? 1 : 0 }`).exports.f(0), 1)
  // `in` operator sibling (module/collection.js): a numeric key must
  // ToPropertyKey-probe an OBJECT's dyn-props the same way a string key
  // already does, not just check ARRAY/TYPED in-range membership.
  is(jz(`const o = {}; o['1'] = 9
    let nums = []; nums.push(1)
    export let f = (j) => (nums[j] in o) ? 1 : 0`).exports.f(0), 1)
  is(jz(`const o = {}; o['2'] = 9
    let nums = []; nums.push(1)
    export let f = (j) => (nums[j] in o) ? 1 : 0`).exports.f(0), 0)
  // Map keys are SameValueZero, NOT ToPropertyKey — must NOT be conflated
  // with the OBJECT/HASH dyn-props fix above (a Map's numeric key stays a
  // real number key, never coerced to a string).
  is(jz(`const m = new Map()
    let nums = []; nums.push(1)
    export let f = (j) => { m.set(nums[j], 'x'); return m.has('1') ? 1 : 0 }`).exports.f(0), 0)
  // Re-audit #5 finding #1 (2026-07-30): a numeric key PROVEN VAL.NUMBER at
  // compile time on an unknown receiver used to skip dispatch entirely and
  // route array-only (__typed_idx), silently reading undefined for an
  // OBJECT/HASH receiver. Fixed by a receiver-kind guard (module/array.js
  // "Proven-NUMBER key, receiver kind still unproven" arm): ARRAY/TYPED still
  // take the lean typed-array read (no runtime dispatch beyond one pointer-
  // kind tag test — no __is_str_key/__to_str call, since the key is already
  // proven non-string); OBJECT/HASH takes the SAME ToPropertyKey dyn-props
  // probe the runtime-dispatched sibling arm already used. `o[n]` for a
  // proven-number local `n` now reads the value stored under the literal
  // string key `o['1']`, matching JS.
  is(jz(`const o = {}; o['1'] = 9
    export let f = () => { let n = 1; return o[n] | 0 }`).exports.f(), 9)
})

// Presence is a schema fact, not a value fact.
test('dyn-keys: an index key reads a string, a runtime length key an array', () => {
  const pick = `const pick = (k) => k ? 'ab' : { 0: 'z', 1: 'y' }`
  for (const [name, body] of [['runtime key', '(k, key) => pick(k)[key]'], ['literal key', "(k) => pick(k)['1'] + pick(k)['0']"],
    ['proven string key', "(k, n) => pick(k)[String(n)]"]]) {
    const src = `${pick}
export const run = ${body}`, want = oracle(src).run
    for (const optimize of levels(0, 2, 3)) {
      const got = jz(src, { optimize }).exports.run
      for (const args of [[1, '0'], [1, '1'], [1, 'length'], [1, '2'], [0, '0'], [0, '1'], [1, 0], [0, 1]])
        is(got(...args), want(...args), `${name} ${args} O${optimize}`)
    }
  }
  // keys the in-place digit test reads both ways: packed (short ASCII) and
  // heap (long, non-ASCII, a slice), canonical or not
  const edges = `const pick = (k) => k ? 'abcdefghijkl' : { 0: 'z', 1: 'y' }
    const keys = ['01', '', 'é', 'abcdefgh', '-0', '1.0', ' 1', '11', '12']
    export const run = (k, i) => [pick(k)[keys[i]], pick(k)[('éé' + i).slice(2)]]`
  const edgeWant = oracle(edges).run
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(edges, { optimize }).exports.run
    for (const k of [0, 0, 1, 0]) for (let i = 0; i < 9; i++)
      is(got(k, i), edgeWant(k, i), `edge key ${k} ${i} O${optimize}`)
  }
  // a runtime 'length' key read an array's as undefined and absent (a typed
  // array's answered)
  const src = `const keys = ['length', '1', 'x']
    export const run = (k, i) => { const a = k ? new Float64Array(3) : [5, 6]; return [a[keys[i]], keys[i] in a] }`
  const want = oracle(src).run
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports.run
    for (const k of [0, 0, 1, 0]) for (const i of [0, 1, 2])
      is(got(k, i), want(k, i), `length key ${k} ${i} O${optimize}`)
  }
})

test('in: a closed schema answers dynamic membership structurally, without __dyn_get', () => {
  const src = `export let f = (k) => {
    let o = { nil: null, undef: undefined, errorClasses: null, '1': undefined, undefined: null }
    return k in o
  }`
  for (const optimize of levels(0, 2, 3)) {
    const f = jz(src, { optimize }).exports.f
    is(f('nil'), true, `O${optimize}: null-valued field is present`)
    is(f('undef'), true, `O${optimize}: undefined-valued field is present`)
    is(f('errorClasses'), true, `O${optimize}: runtime heap-string key uses content equality`)
    is(f(1), true, `O${optimize}: ToPropertyKey numeric key reaches schema name '1'`)
    is(f(undefined), true, `O${optimize}: ToPropertyKey undefined key reaches schema name 'undefined'`)
    is(f('missing'), false, `O${optimize}: absent field stays absent`)
  }

  const wat = compile(src, { optimize: 3, wat: true })
  ok(!wat.includes('(func $__dyn_get') && !wat.includes('$__dyn_has'), 'closed-schema membership does not pull the dynamic getter family')
  ok(!wat.includes('$__dyn_props'), 'closed-schema membership does not pull sidecar/global dynamic-property storage')
  // Helper selection belongs to emission; watr may inline the selected helper.
  ok(compile(src, { optimize: { level: 3, watr: false }, wat: true }).includes('$__str_eq'), 'a long schema name uses content equality')

  const ssoWat = compile(`export let f = (k) => {
    let o = { nil: null, undef: undefined }
    return k in o
  }`, { optimize: 3, wat: true })
  ok(!ssoWat.includes('(func $__dyn_get') && !ssoWat.includes('$__dyn_has'), 'SSO-only schema does not pull __dyn_get')
  ok(!ssoWat.includes('$__dyn_props'), 'SSO-only schema does not pull dynamic-property storage')
  ok(!ssoWat.includes('$__str_eq'), 'canonical SSO names compare by bits without __str_eq')
})

test('in: the closed-schema key expression is evaluated once before ToPropertyKey', () => {
  const src = `export let f = () => {
    let calls = 0
    let key = () => { calls++; return 1 }
    let o = { '1': null }
    let present = key() in o
    return calls * 10 + present
  }`
  for (const optimize of levels(0, 2, 3))
    is(jz(src, { optimize }).exports.f(), 11, `O${optimize}: one key call, then numeric ToPropertyKey`)
})

test('in: open, aliased, deleted, and large schemas retain runtime membership dispatch', () => {
  const cases = [
    ['alias', `let o = { fixed: undefined }; let alias = o; alias[k] = 1; return k in o`, 'added', true],
    ['computed write', `let o = { fixed: undefined }; o[k] = 1; return k in o`, 'added', true],
    ['computed delete', `let o = { fixed: undefined }; delete o[k]; return k in o`, 'fixed', false],
    ['large-schema budget', `let o = {
      a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9,
      j: 10, k: 11, l: 12, m: 13, n: 14, o: 15, p: 16, q: 17
    }; return k in o`, 'q', true],
  ]
  for (const [name, body, key, expected] of cases) {
    const src = `export let f = (k) => { ${body} }`
    for (const optimize of levels(0, 2, 3))
      is(jz(src, { optimize }).exports.f(key), expected, `O${optimize}: ${name}`)
    ok(compile(src, { optimize: { level: 3, watr: false }, wat: true }).includes('$__dyn_has'),
      `${name} bypasses the closed-schema path`)
  }
  // A literal-key write outside the layout declares the key in the literal
  // (plan/declare-written-keys.js): the schema stays closed, membership too.
  const declared = `export let f = (k) => { let o = { fixed: undefined }; o.added = 1; return k in o }`
  for (const optimize of levels(0, 2, 3)) is(jz(declared, { optimize }).exports.f('added'), true, `O${optimize}: declared literal write`)
  ok(!compile(declared, { optimize: 3, wat: true }).includes('$__dyn_has'), 'a declared key keeps the closed-schema path')
})

// A factory's literal computes a value (`{ buf: new Uint8Array(n) }`), and no
// code can name the object while its values run: the writes right after it
// are as definite as after a literal of constants, so their keys take slots
// (watr's makeByteBuf). A call there still observes a literal pending before
// it, whose later write stays out of its layout.
test('declared literal keys: a call in a literal\'s own values keeps the writes after it definite', () => {
  const SRC = `const make = (n) => {
    const b = { buf: new Uint8Array(n), length: 0 }
    b.push = (x) => { b.buf[b.length++] = x; return b.length }
    b.size = () => b.length
    return b
  }
  const put = (out, x) => { out.push(x); return out }
  export const f = (n) => {
    const a = [], b = make(n)
    for (let i = 0; i < n; i++) { put(a, i); put(b, i * 2) }
    return a.length * 1000 + b.size() * 10 + b.buf[n - 1] + ('push' in b ? 1 : 0)
  }
  let first = { x: 1 }
  const peek = () => Object.keys(first).length
  let second = { y: peek() }
  first.z = 2
  export const g = () => second.y * 10 + peek()`
  const host = oracle(SRC)
  for (const optimize of levels(0, 2, 3)) {
    const ex = jz(SRC, { optimize }).exports
    is(ex.f(8), host.f(8), `O${optimize}: methods written after a computed literal`)
    is(ex.g(), host.g(), `O${optimize}: a later literal's call sees the earlier literal without its later key`)
  }
  ok(!compile(SRC.slice(0, SRC.indexOf('let first')), { optimize: 3, wat: true }).includes('$__dyn_set'),
    'the factory\'s methods are slots, no dynamic store')
})

// The runtime `in` (every receiver the closed-schema path cannot decide) read
// the property and reported "non-nullish", so a present null or undefined
// field was absent: watr's `node[1][0] in TRUNC_OF_CONVERT[op]` (a table whose
// values are null) never fired in the kernel, and the kernel kept
// `(i32.trunc_sat_f64_s (f64.convert_i32_s x))` where native folded it. The
// probe is the read's own lookup chain with a miss told apart from a stored
// value (`__dyn_has` over `__dyn_get_t_hm`), against the JS oracle.
test('in: runtime membership sees a present null or undefined field on every receiver', () => {
  const SRC = `const TABLE = {
    'i32.trunc_sat_f64_s': { 'f64.convert_i32_s': null },
    'i64.trunc_sat_f64_s': { 'f64.convert_i32_s': 'i64.extend_i32_s', 'f64.convert_i32_u': 'i64.extend_i32_u' },
  }
  const FLAT = { a: null, b: undefined, c: 0, d: 'x' }
  export const nested = (op, inner) => { const toc = TABLE[op]; return toc && inner in toc ? 1 : 0 }
  export const durable = (k) => k in FLAT ? 1 : 0
  export const durableWrite = (k) => { FLAT[k] = undefined; return (k in FLAT ? 1 : 0) + ('zz' in FLAT ? 2 : 0) }
  export const ephemeral = (k, v) => { const o = { fixed: 1 }; o[k] = v; o.n = null; return (k in o ? 1 : 0) + ('n' in o ? 2 : 0) + ('fixed' in o ? 4 : 0) + ('zz' in o ? 8 : 0) }
  export const deleted = (k) => { const o = { fixed: null }; o[k] = undefined; delete o[k]; return (k in o ? 1 : 0) + ('fixed' in o ? 2 : 0) }
  export const numeric = (n) => { const o = {}; o[n] = null; return (n in o ? 1 : 0) + (String(n) in o ? 2 : 0) + ((n + 1) in o ? 4 : 0) }
  export const onArray = (k) => { const a = [null, undefined]; a[k] = undefined; return (0 in a ? 1 : 0) + (1 in a ? 2 : 0) + (2 in a ? 4 : 0) + (k in a ? 8 : 0) + ('length' in a ? 16 : 0) }
  export const hashed = (k) => { const h = Object.fromEntries([['a', null], ['b', undefined]]); return (k in h ? 1 : 0) + ('zz' in h ? 2 : 0) }`
  const host = oracle(SRC)
  const calls = [
    ['nested', ['i32.trunc_sat_f64_s', 'f64.convert_i32_s']], ['nested', ['i32.trunc_sat_f64_s', 'f64.convert_i32_u']], ['nested', ['i64.trunc_sat_f64_s', 'f64.convert_i32_u']], ['nested', ['zz', 'f64.convert_i32_s']],
    ['durable', ['a']], ['durable', ['b']], ['durable', ['c']], ['durable', ['e']],
    ['durableWrite', ['c']], ['durableWrite', ['added']],
    ['ephemeral', ['u', undefined]], ['ephemeral', ['nil', null]], ['ephemeral', ['v', 1]],
    ['deleted', ['gone']], ['numeric', [1]], ['numeric', [-1]],
    ['onArray', ['prop']], ['onArray', [1]],
    ['hashed', ['a']], ['hashed', ['b']],
  ]
  for (const optimize of levels(0, 1, 2)) {
    const ex = jz(SRC, { optimize, memory: 64 }).exports
    for (const [fn, args] of calls) is(ex[fn](...args), host[fn](...args), `O${optimize}: ${fn}(${args.map(a => JSON.stringify(a)).join(', ')})`)
  }
})

// A deleted schema field keeps undefined in its slot (a static read is JS's
// `o.a` after the delete) and its absence in the object's header, the
// deleted-slot mask (layout.js): presence and enumeration tell a deleted field
// from a present undefined, `'a' in {a: undefined}`. Every receiver here is
// unkinded (`pick` returns several shapes), so `in`, hasOwnProperty, Object.keys
// and for-in take the runtime chain; the wide schema exercises the sticky bit
// past slot 31. Against the JS oracle at O0, O1 and O2.
test('in: a deleted field is absent, a present undefined field is present, through the runtime chain', () => {
  const SRC = `const has = (o, k) => k in o
  const own = (o, k) => o.hasOwnProperty(k)
  const keys = (o) => Object.keys(o).join(',')
  const count = (o) => { let n = 0; for (const k in o) n++; return n }
  const wide = () => ({ ${Array.from({ length: 34 }, (_, i) => `s${i}: ${i}`).join(', ')} })
  const pick = (n) => n === 0 ? { a: undefined, b: 1 } : n === 1 ? { c: 2 } : n === 2 ? [1, 2] : n === 3 ? wide() : new Map([['a', 1]])
  export const present = (n, k) => has(pick(n), k)
  export const presentOwn = (n, k) => own(pick(n), k)
  export const presentKeys = (n) => keys(pick(n))
  export const deleted = (n, k, q) => { const o = pick(n); delete o[k]; return has(o, q) }
  export const deletedOwn = (n, k, q) => { const o = pick(n); delete o[k]; return own(o, q) }
  export const deletedKeys = (n, k) => { const o = pick(n); delete o[k]; return keys(o) }
  export const deletedCount = (n, k) => { const o = pick(n); delete o[k]; return count(o) }
  export const deletedRead = (k) => { const o = { a: 5, b: 1 }; delete o[k]; return o.a === undefined }
  export const deletedJson = (n, k) => { const o = pick(n); delete o[k]; return JSON.stringify(o) }
  export const deletedClone = (n, k, q) => { const o = pick(n); delete o[k]; const c = { ...o }; return has(c, q) }
  export const rewritten = (n, k, v, q) => { const o = pick(n); delete o[k]; o[k] = v; return has(o, q) }
  export const rewrittenCount = (n, k, v) => { const o = pick(n); delete o[k]; o[k] = v; return count(o) }
  export const writtenUndefined = (n, k, q) => { const o = pick(n); o[k] = undefined; return has(o, q) }
  export const writtenUndefinedKeys = (n, k) => { const o = pick(n); o[k] = undefined; return keys(o) }`
  const host = oracle(SRC)
  const calls = [
    ['present', [0, 'a']], ['present', [0, 'b']], ['present', [0, 'z']], ['present', [1, 'a']], ['present', [3, 's33']],
    ['presentOwn', [0, 'a']], ['presentOwn', [0, 'z']], ['presentKeys', [0]],
    ['deleted', [0, 'a', 'a']], ['deleted', [0, 'a', 'b']], ['deleted', [0, 'b', 'b']], ['deleted', [3, 's33', 's33']], ['deleted', [3, 's33', 's32']], ['deleted', [3, 's5', 's5']],
    ['deletedOwn', [0, 'a', 'a']], ['deletedOwn', [0, 'a', 'b']],
    ['deletedKeys', [0, 'a']], ['deletedKeys', [0, 'b']], ['deletedKeys', [3, 's33']], ['deletedKeys', [3, 's0']],
    ['deletedCount', [0, 'a']], ['deletedCount', [3, 's32']], ['deletedRead', ['a']],
    ['deletedJson', [0, 'a']], ['deletedJson', [0, 'b']], ['deletedClone', [0, 'a', 'a']], ['deletedClone', [0, 'a', 'b']],
    ['rewritten', [0, 'a', 1, 'a']], ['rewritten', [0, 'a', undefined, 'a']], ['rewritten', [3, 's33', 7, 's33']], ['rewrittenCount', [0, 'a', 1]],
    ['writtenUndefined', [0, 'b', 'b']], ['writtenUndefined', [1, 'c', 'c']], ['writtenUndefined', [1, 'z', 'z']],
    ['writtenUndefinedKeys', [0, 'b']], ['writtenUndefinedKeys', [1, 'z']],
  ]
  for (const optimize of levels(0, 1, 2)) {
    const ex = jz(SRC, { optimize, memory: 64 }).exports
    for (const [fn, args] of calls) is(ex[fn](...args), host[fn](...args), `O${optimize}: ${fn}(${args.map(a => JSON.stringify(a)).join(', ')})`)
  }
})

// A schema id proves layout, not receiver identity. In each case below the
// queried name receives an already-aliased object through an inferred edge;
// writes happen through the source name.
test('in: inferred-schema aliases cannot bypass source-side shape mutations', () => {
  const cases = [
    ['returned alias queried through result', `let source = { fixed: undefined }
      let get = () => source
      export let f = (k) => { let alias = get(); source[k] = 1; return k in alias }`],
    ['returned alias mutates literal source', `let source = { fixed: undefined }
      let get = () => source
      export let f = (k) => { let alias = get(); alias[k] = 1; return k in source }`],
    ['parameter alias', `let has = (k, alias) => k in alias
      export let f = (k) => { let source = { fixed: undefined }; source[k] = 1; return has(k, source) }`],
    ['container alias', `export let f = (k) => {
      let source = { fixed: undefined }, holder = [source], alias = holder[0]
      source[k] = 1
      return k in alias
    }`],
  ]
  for (const [name, src] of cases) for (const optimize of levels(0, 2, 3)) {
    is(jz(src, { optimize }).exports.f('added'), true, `O${optimize}: ${name}`)
    ok(compile(src, { optimize: { level: optimize, watr: false }, wat: true }).includes('$__dyn_has'),
      `O${optimize}: ${name} retains runtime dispatch`)
  }
})

// A schema field lives in its slot only (module/collection.js
// buildObjectSchemaSetArm's invariant): a dynamic read of a schema key is the
// slot through the schema arm, so no literal mirrors its fields into the
// per-object sidecar and no dot write re-mirrors them, whatever the program's
// computed-key reach (`__dyn_set` is emitted for a computed-key WRITE only).
test('dyn-reach: a dyn-read schema and an untouched sibling both read through their slots, no mirror', () => {
  // b's OWN sid is the only entry a resolvable `b[k]` read adds to
  // dynPointsTo — a's sid (a DIFFERENT schema, never itself a `[]`/for-in
  // receiver) is not in it; neither construction mirrors anything.
  const src = `export let f = (k) => {
    let a = { aOnly: 1 }
    let b = { bOnly: 2 }
    let touched = b[k]
    a.aOnly = a.aOnly + 41
    return a.aOnly + (touched|0)
  }`
  for (const optimize of levels(0, 2, 3)) {
    is(jz(src, { optimize }).exports.f('bOnly'), 44, `O${optimize}: clean schema a reads/writes through the plain static path`)
    is(jz(src, { optimize }).exports.f('missing'), 42, `O${optimize}: clean schema a stays correct when the dyn read misses`)
  }
  // O0: no inlining to collapse call-site text, so a direct count is exact.
  const wat = compile(src, { optimize: 0, wat: true })
  is((wat.match(/\(call \$__dyn_set/g) || []).length, 0,
    'no __dyn_set call site: neither construction mirrors a field, and a\'s later dot write is a plain slot store')

  // for-in (prepare's `__keys_ro` lowering, the Object.keys scaffold) walks
  // the schema then the sidecar: every field enumerates without a mirror.
  const enumSrc = `export let f = (k) => {
    let b = { bOnly: 2, bTwo: 3 }
    let touched = b[k]
    let keys = ''
    for (let kk in b) keys += kk + ','
    return keys + '|' + touched
  }`
  for (const optimize of levels(0, 2, 3))
    is(jz(enumSrc, { optimize }).exports.f('bOnly'), 'bOnly,bTwo,|2', `O${optimize}: for-in over the dyn-reached schema enumerates every field`)

  // The historical corruption class (a stale construction-time sidecar copy
  // masked a later plain dot-write: "this silently dropped `p.then =
  // closure`..."): a dynamic read after a dot write sees the slot's value.
  const syncSrc = `export let f = (k) => {
    let b = { bOnly: 2 }
    let before = b[k]
    b.bOnly = 99
    let after = b[k]
    return before + '|' + after
  }`
  for (const optimize of levels(0, 2, 3))
    is(jz(syncSrc, { optimize }).exports.f('bOnly'), '2|99', `O${optimize}: a plain dot-write after construction stays visible to a later dynamic read`)
})

test('dyn-reach: an unresolvable dyn-key receiver fails closed to ALL, and still no schema mirrors', () => {
  // `o` is a raw, untyped parameter: sidOf(o) cannot resolve and o's kind
  // isn't provably non-OBJECT (KEYED_EXEMPT_VALS) either, so dynPointsTo
  // becomes the 'ALL' top sentinel — schemaDynReach then answers true for
  // EVERY sid, including a's, which `o[k]` never itself touches by name.
  // `a` must escape (returned) to rule out an unrelated, orthogonal
  // optimization (SRoA flat-object locals, src/compile/emit-assign.js) from
  // pre-empting the question entirely: a real heap object under ALL reach
  // is built from its slots alone.
  const src = `export let f = (o, k) => {
    let a = { aOnly: 1 }
    let touched = o[k]
    a.aOnly = a.aOnly + (touched|0)
    return a
  }`
  for (const optimize of levels(0, 2, 3))
    is(jz(src, { optimize }).exports.f(0, 'x').aOnly, 1, `O${optimize}: value correctness holds under the ALL-sentinel fallback`)

  const wat = compile(src, { optimize: 0, wat: true })
  is((wat.match(/\(call \$__dyn_set/g) || []).length, 0,
    'under the ALL sentinel a still mirrors nothing: its construction stores slots, its later write is a slot store')
})

test('dyn-reach: union points-to — a polymorphic param reaches exactly its 2 call-site schemas; every schema reads through its slots', () => {
  // dispatch's `node` param has no single sid: callA passes a {tag,val}
  // literal, callB passes a DIFFERENT {tag,other} literal — two distinct
  // schemas, neither a single-sid answer. `c` is a third, sibling schema
  // never itself a [] read/for-in receiver anywhere — it must escape
  // (returned whole, not just a field) so it's a REAL heap object regardless
  // of any unrelated flat-local optimization.
  const src = `
    function dispatch(node, k) { return node[k] | 0 }
    function callA(k) { return dispatch({tag: 1, val: 10}, k) }
    function callB(k) { return dispatch({tag: 2, other: 20}, k) }
    export let f = (which, k) => {
      let c = { cOnly: 1 }
      let r = which === 1 ? callA(k) : callB(k)
      c.cOnly = c.cOnly + r
      return c
    }
  `
  for (const optimize of levels(0, 2, 3)) {
    is(jz(src, { optimize }).exports.f(1, 'val').cOnly, 11, `O${optimize}: schema A's field resolves through the polymorphic param`)
    is(jz(src, { optimize }).exports.f(2, 'other').cOnly, 21, `O${optimize}: schema B's field resolves through the SAME polymorphic param`)
    is(jz(src, { optimize }).exports.f(1, 'missing').cOnly, 1, `O${optimize}: an absent key still misses cleanly`)
  }
  // O0: no inlining to collapse call-site text, so a direct count is exact
  // (mirrors the fail-closed pin above).
  const wat = compile(src, { optimize: 0, wat: true })
  is((wat.match(/\(call \$__dyn_set/g) || []).length, 0,
    'no __dyn_set call: the reached schemas A and B read node[k] through the schema arm, c is untouched')
})

test('dyn-reach: union points-to — an unresolvable call-site argument degrades that param to ALL (fail closed)', () => {
  // callC passes a plain LOCAL VARIABLE `x` — bound to a literal, but not
  // itself a parameter of callC, so it's outside the two shapes
  // resolveParamUnion resolves (a `{}` literal argument; a bare name that is
  // itself the CALLER's own parameter). dispatch2's `node` param unions to
  // 'ALL': every schema in the program — including `c`, never itself a []
  // read/for-in receiver — is reachable, exactly the pre-existing
  // fail-closed behavior the previous test pins for a raw untyped param; the
  // values resolve through the slots either way.
  const src = `
    function dispatch2(node, k) { return node[k] | 0 }
    function callA(k) { return dispatch2({tag: 1, val: 10}, k) }
    function callC(k) { let x = { flag: 3, third: 30 }; return dispatch2(x, k) }
    export let f = (which, k) => {
      let c = { cOnly: 1 }
      let r = which === 1 ? callA(k) : callC(k)
      c.cOnly = c.cOnly + r
      return c
    }
  `
  for (const optimize of levels(0, 2, 3)) {
    is(jz(src, { optimize }).exports.f(1, 'val').cOnly, 11, `O${optimize}: schema A's field still resolves correctly under the ALL fallback`)
    is(jz(src, { optimize }).exports.f(2, 'third').cOnly, 31, `O${optimize}: the unresolvable call site's own schema still resolves correctly under the ALL fallback`)
  }
  const wat = compile(src, { optimize: 0, wat: true })
  is((wat.match(/\(call \$__dyn_set/g) || []).length, 0,
    'no __dyn_set call under ALL: schema A, x\'s schema and c are built from their slots, c\'s later plain write is a slot store')
})

// A literal is built from its slots alone, so its sidecar is installed on
// demand by the first computed-key write of a key outside the schema
// (__dyn_set, module/collection.js), whichever route the object took to get
// there. Each case is the JS oracle's own answer: the read of a schema key
// after a computed write, the read of the added key, and the enumeration
// order afterwards (schema keys in declaration order, then added keys in
// insertion order).
test('dyn-keys: a computed write reaches a slot-built literal through every route', () => {
  const SRC = `
    const mk = (v) => ({ x: v, y: v + 1 })
    const write = (o, k, v) => { o[k] = v; return o }
    class P { constructor(v) { this.x = v; this.y = v + 1 } }
    const probe = (o) => { let ks = ''; for (const k in o) ks += k + ':' + o[k] + ','; return ks }
    export const direct = (k, v) => { const o = { x: 1, y: 2 }; o[k] = v; return probe(o) + '|' + o.x + '|' + o[k] }
    export const viaCall = (k, v) => { const o = write(mk(10), k, v); return probe(o) + '|' + o.x + '|' + o[k] }
    export const viaArray = (k, v) => { const a = [mk(1), mk(2)]; a[1][k] = v; return probe(a[1]) + '|' + probe(a[0]) }
    export const viaClosure = (k, v) => { const o = mk(5); const set = () => { o[k] = v }; set(); return probe(o) + '|' + o.y }
    export const viaClass = (k, v) => { const p = new P(7); p[k] = v; return probe(p) + '|' + p.x + '|' + p[k] }
    export const viaAssign = (k, v) => { const o = Object.assign({ x: 0, y: 0 }, { x: 3 }); o[k] = v; return probe(o) + '|' + o.x }
    export const twice = (k, k2, v) => { const o = mk(1); o[k] = v; o[k2] = v + 1; o.x = 9; return probe(o) + '|' + Object.keys(o).length }`
  const host = oracle(SRC)
  const calls = [
    ['direct', ['x', 5]], ['direct', ['z', 5]],
    ['viaCall', ['y', 6]], ['viaCall', ['added', 6]],
    ['viaArray', ['x', 8]], ['viaArray', ['w', 8]],
    ['viaClosure', ['y', 4]], ['viaClosure', ['q', 4]],
    ['viaClass', ['x', 2]], ['viaClass', ['extra', 2]],
    ['viaAssign', ['y', 1]], ['viaAssign', ['n', 1]],
    ['twice', ['a', 'b', 1]], ['twice', ['x', 'b', 1]], ['twice', ['b', 'a', 1]],
  ]
  for (const optimize of levels(0, 2, 3)) {
    const ex = jz(SRC, { optimize }).exports
    for (const [fn, args] of calls) is(ex[fn](...args), host[fn](...args), `O${optimize}: ${fn}(${args.map(a => JSON.stringify(a)).join(', ')})`)
  }
})

// The deleted-slot mask (layout.js) marks a slot; the slot is the field's only
// home, so a plain slot store makes the field present again whether the store
// is static (`o.a = v`, which touches no mask) or dynamic (`o[k] = v`, which
// also clears the bit): a marked slot is deleted while it holds undefined. (A
// rewritten field enumerates in slot order, JS appends it: the mask commit's
// open, so the count is pinned, not the order.)
test('in: a deleted field written again through a static dot write is present', () => {
  const SRC = `const has = (o, k) => k in o
  const count = (o) => { let n = 0; for (const k in o) n++; return n }
  export const other = () => (has({ c: 3 }, 'c') ? 1 : 0) + count({ c: 3 })
  export const rewritten = (k, v) => { const o = { a: 1, b: 2 }; delete o[k]; o.a = v; return (has(o, 'a') ? 1 : 0) + (has(o, k) ? 2 : 0) + (o[k] === v ? 4 : 0) + count(o) * 8 }
  export const rewrittenDyn = (k, q, v) => { const o = { a: 1, b: 2 }; delete o[k]; o[q] = v; return (has(o, 'a') ? 1 : 0) + (has(o, k) ? 2 : 0) + count(o) * 8 }`
  const host = oracle(SRC)
  const calls = [['other', []], ['rewritten', ['a', 5]], ['rewritten', ['b', 5]],
    ['rewrittenDyn', ['a', 'a', 5]], ['rewrittenDyn', ['a', 'a', undefined]], ['rewrittenDyn', ['b', 'a', 5]]]
  for (const optimize of levels(0, 1, 2)) {
    const ex = jz(SRC, { optimize }).exports
    for (const [fn, args] of calls) is(ex[fn](...args), host[fn](...args), `O${optimize}: ${fn}(${args.map(a => JSON.stringify(a)).join(', ')})`)
  }
})

// The read-side reach (collectSlotWriteHazards' dynPointsTo) names a receiver
// sidOf cannot by the summary's kind per site, and classes a numeric key: a
// number addresses a schema slot only through its canonical-integer string, so
// `node[1]` on a parameter of unknown kind (the AST walker's shape) reaches the
// integer-named schemas alone. Host-visible literals must allocate independently
// because memory.write can mutate them between calls.
test('dyn-reach: host-visible literals allocate regardless of dynamic-key reach', () => {
  const lits = `export const mk = () => ({ x: 1, y: 2 })\nexport const mk1 = () => ({ 1: 10, 2: 20 })\n`
  const cases = [
    ['numeric literal key', `export const first = (node) => node[1]`, true, true],
    ['numeric counter key', `export const scan = (src) => { let n = 0; for (let i = 0; i < src.length; i++) if (src[i] === 40) n++; return n }`, true, true],
    ['array receiver', `const T = [1, 2, 3]\nexport const at = (i) => T[i]`, true, true],
    ['string key', `export const get = (o, k) => o[k]`, true, true],
  ]
  for (const [name, fn, mkAllocs, mk1Allocs] of cases) {
    const src = lits + fn
    const wat = compile(src, { optimize: 0, wat: true })
    is(/__alloc_hdr/.test(funcWat(wat, 'mk')), mkAllocs, `${name}: {x, y} ${mkAllocs ? 'allocates per evaluation' : 'is the shared static instance'}`)
    is(/__alloc_hdr/.test(funcWat(wat, 'mk1')), mk1Allocs, `${name}: {1, 2} ${mk1Allocs ? 'allocates per evaluation' : 'is the shared static instance'}`)
    const ex = jz(src, { optimize: 0 }).exports
    is(ex.mk().x + ex.mk().y, 3, `${name}: {x, y} reads`)
    is(ex.mk1()[1] + ex.mk1()[2], 30, `${name}: {1, 2} reads`)
  }
})

// Unsound two ways: (1) an ABSENT key reads real JS `undefined` at runtime —
// not a value of the observed kind;
test('Map: .get() on an absent key behaves as real undefined, not the census kind (audit P0)', () => {
  is(run(`const m = new Map(); m.set('a', 1); return m.get('b') + 1`), NaN)  // undefined + 1 === NaN
  is(run(`const m = new Map(); m.set('a', 1); return String(m.get('b'))`), 'undefined')  // NOT "NaN"
})

test('Map: a write through an alias is not lost to a stale census kind (audit P0)', () => {
  // m.set('k', 1) alone would (wrongly) settle the census at NUMBER; the
  // syntactic-name scan never observes the alias.set() STRING write below,
  // so a sound consumer must not trust a stale NUMBER kind for m.get('k').
  is(run(`const m = new Map(); m.set('k', 1)
    const alias = m; alias.set('k', 'oops1')
    return m.get('k') - 0`), NaN)  // 'oops1' - 0 === NaN, same as plain JS
})

// FIXED (Slice 1, value-join): dictValueKindOf (kind.js, consumed by
// VT['[]']/VT['.']) had the SAME absent-key exact-promotion unsoundness as the
// reverted mapValueKindOf — the census is "every value ever WRITTEN", not "this key
// exists".
test('dict: .get()-equivalent read on an absent key behaves as real undefined (Slice 1, dict-census sibling of audit P0)', () => {
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1; const rk = 'zz'; return d[rk] + 1`), NaN)  // undefined + 1 === NaN
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1; const rk = 'zz'; return String(d[rk])`), 'undefined')
})

// FIXED (Slice 3, nameEscapes alias gate): dictValueKindOf (the ALREADY-LIVE dict
// census consumer) had the SAME alias-write unsoundness as the reverted
// mapValueKindOf — the census keys observations by SYNTACTIC receiver name
// (analyze.js's dictValueTypeOf same-body scan), so a write through an alias (`const
// a = d; a[k] = v`) is invisible to a census keyed on `d`, leaving a stale
// exact-kind claim live after the alias write changes the real value's kind. Closed
// by gating `dictValueKindOf` on `ctx.types.nameEscapes.has(name)` (kind.js) — `d`
// lands in nameEscapes the moment it's read in a value position anywhere (here, the
// `const alias = d` initializer). Repro confirmed red at HEAD (both with and without
// the kind.js gate alone — the nameEscapes bug meant the gate had nothing to
// consult): `jz = 'oops1'` (a raw NaN-boxed string pointer surviving `- 0`
// bit-for-bit, decoded back to the string by the host bridge) vs `JS = NaN`.
// String() is NOT a distinguishing case here (unlike the Slice 1 absent-key repro
// above) — Slice 1's censusMaybeUndefined already routes ANY node where
// dictValueKindOf(name) is truthy through toStrI64/__to_str's fully general,
// runtime-tag-correct path for String(), regardless of whether the exact-kind claim
// itself was sound — confirmed this already returned 'oops1' correctly even at HEAD,
// pre-Slice-3.
test('dict: a write through an alias is not lost to a stale census kind (audit P0 sibling, Slice 3)', () => {
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1
    const alias = d; const wk2 = 'k'; alias[wk2] = 'oops1'
    return d[wk2] - 0`), NaN)  // 'oops1' - 0 === NaN, same as plain JS
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1
    const alias = d; const wk2 = 'k'; alias[wk2] = 'oops1'
    return String(d[wk2])`), 'oops1')  // already correct pre-Slice-3 (see comment above) — control, not a flip
})

// FIXED (Slice 5 site survey — LEAK A): emitLooseEq/emitStrictEq's
// (src/compile/emit.js) raw `f64.eq`/`f64.ne` fast path fired whenever EITHER
// side's static kind was VAL.NUMBER, with no runtime tag check — unlike
// arithmetic (toNumF64) and String(), this never called
// censusMaybeUndefined/coerceNullishToNum at all. IEEE-754 f64.eq is FALSE for
// any NaN operand, always — including two bit-identical NaN-boxed `undefined`
// sentinels — so `x === y` where BOTH x and y are genuinely `undefined` at
// runtime (one masquerading as a proven NUMBER via a dict census absent-key
// claim) wrongly read false; JS reads true. The relational family
// (`<`/`>`/`<=`/`>=`, cmpOp) does NOT have this bug — checked as part of the
// same survey: JS's `ToNumber(undefined) = NaN`, "compared to NaN" is always
// false, which is exactly what an UNGUARDED f64 relational op already returns
// for ANY NaN-boxed operand — no fix needed there (kept as a passing control
// below).
test('dict: strict/loose equality between two independently-maybe-undefined reads (Slice 5 LEAK A)', () => {
  // one side a real (non-census) undefined-holding local
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1; const rk = 'zz'
    let u
    return d[rk] === u ? 1 : 0`), 1)
  // both sides independent absent-key dict reads
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1; const rk = 'zz'; const rk2 = 'yy'
    return d[rk] === d[rk2] ? 1 : 0`), 1)
  // loose eq, one side NUMBER-census, other side an unrelated unproven boxed read
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1; const rk = 'zz'
    const other = {}; const owk = 'p'; other[owk] = 1; other[owk] = 'str'
    const ork = 'q'
    return d[rk] == other[ork] ? 1 : 0`), 1)
  // literal `undefined`/`null` sentinel comparisons stay correct (pre-existing carve-out, control)
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1; const rk = 'zz'
    return d[rk] === undefined ? 1 : 0`), 1)
  // relational family needs no fix — NaN-boxed operand already compares false, matching
  // JS's ToNumber(undefined)=NaN semantics (control, not a flip)
  is(run(`const d = {}; const wk = 'a'; d[wk] = 1; const rk = 'zz'
    return d[rk] > 5 ? 1 : 0`), 0)
})

// FIXED (Slice 5 site survey — LEAK B): ir.js's toStrI64 — the SAME function
// module/string.js's `bind('String', …)` already delegates to for the
// maybeUndefined-flagged case, on the stated belief it "falls through to the
// LAST branch... already correct" — had its OWN unguarded `vt === VAL.STRING`
// early return ABOVE that last branch.
test('dict: String() and template literals on a STRING-census absent key (Slice 5 LEAK B)', () => {
  is(run(`const d = {}; const wk = 'a'; d[wk] = 'x'; const wk2 = 'b'; d[wk2] = 'y'
    const rk = 'missing'
    return String(d[rk])`), 'undefined')
  is(run(`const d = {}; const wk = 'a'; d[wk] = 'x'; const wk2 = 'b'; d[wk2] = 'y'
    const rk = 'missing'
    return \`v=\${d[rk]}\``), 'v=undefined')
})

// audit-#8 P0-2: the Map/dict value census's same-body scan (analyze.js
// dictValueTypeOf/mapValueTypeOf) AND the whole-program {fresh:true} half
// (program-facts.js observeProgramSlots) both stopped dead at any nested `=>`
// — a write CAPTURED in a callback (`[0].forEach(() => m.set('y', 'oops'))`)
// was invisible to the census on either side, so a receiver written ONLY
// NUMBER at every syntactically-visible top-level site still read back a stale
// NUMBER census kind after a captured write actually stored a STRING —
// `m.get('y') + 1` compiled straight to f64.add and silently dropped the
// string, returning `'oops'` instead of JS's `'oops1'`.
test('Map: a write captured in a nested callback is not lost to a stale census kind (audit-#8 P0-2)', () => {
  is(jz(`const m = new Map(); m.set('x', 1)
    export let f = () => { [0].forEach(() => m.set('y', 'oops')); return m.get('y') + 1 }`).exports.f(), 'oops1')
})
test('dict: a write captured in a nested callback is not lost to a stale census kind (audit-#8 P0-2, dict sibling)', () => {
  is(jz(`const d = {}; const wk = 'x'; d[wk] = 1
    export let f = () => { [0].forEach(() => { const wk2 = 'y'; d[wk2] = 'oops' }); const rk = 'y'; return d[rk] + 1 }`).exports.f(), 'oops1')
})
// Numeric captured-write control — the dominant real-world shape (`arr.forEach(v =>
// m.set(k, v))`) — a functional-correctness pin only now (audit #9 P0-1: the census
// consumer this comment originally described as "the census win, no fallback to the
// polymorphic-add path" is reverted/dormant, so EVERY `.get()`/dict read takes the
// polymorphic path unconditionally — there is no fast-path win left to keep.
// Historical note: pre-revert, this exact source was manually confirmed via a wasm
// byte-size diff (worktree at 8182e465) to take the narrower numeric codegen; that
// diff is no longer representative.
test('Map: a numeric-only write captured in a nested callback keeps working (control)', () => {
  is(run(`const m = new Map(); [1, 2, 3].forEach(v => m.set('k', v * 2)); return m.get('k') + 1`), 7)
})
// Shadow control: a nested function's OWN param/local reusing the receiver's
// name must NOT poison (or misattribute writes into) the outer census — the
// shadowed `m` inside `g` is a different binding entirely.
test('Map: a same-named local in a nested closure does not poison the outer census (shadow control)', () => {
  is(run(`const m = new Map(); m.set('k', 1)
    const g = (m) => { m.set('k', 'str') }
    g(new Map())
    m.set('k', 2)
    return m.get('k') + 1`), 3)
})
// Read-only capture control: a captured READ (no write) must not disqualify
// the census — only writes matter.
test('Map: a read-only capture does not disqualify the census (control)', () => {
  is(run(`const m = new Map(); m.set('x', 5)
    let s = 0; [0].forEach(() => { s += m.get('x') })
    return s + 1`), 6)
})

// audit-#8 P0-4 Part 3 (2026-08-03): unary '-'/'~' on a maybeUndefined-BIGINT
// receiver (Map.get() or a dict DYNAMIC-key read whose census claims BIGINT)
// used to i64-negate/complement the UNDEF_NAN sentinel's raw bits, producing a
// garbage bigint-shaped float. Real JS: unary ops ToNumeric a single operand —
// undefined's ToNumeric is the Number NaN, no TypeError (contrast the binary
// '+'/'-'/etc. case above, which DOES throw — a second operand's type to
// mismatch against). Present-key case — FIXED (Slice 5, the `presentKindUnboxed`
// family — the last named value-wrong family from the audit campaign). FIXED
// with a LANE/KIND-INFORMATION fix, not a representation change (the raw-i64
// BigInt carrier doctrine stays as-is): `censusBigintSentinelKind` (kind.js)
// recognizes a census-BIGINT return tail — bare dict/Map read, call-result, or
// `-`/`~` wrapping one — and `synthesizeBoundaryWrappers` emits a NEW
// `jz:i64exp` result marker (`s`: 1 = bare read/call-result, sentinel bits =
// UNDEF_NAN → `undefined`; 2 = unary `-`, sentinel = NaN's bits → `NaN`; 3 =
// unary `~`, sentinel = `-1`'s bits → `-1`) instead of the generic `r` marker.
// interop.js's new `decodeBigintSentinel` checks the raw i64 result against
// exactly that sentinel's fixed bit pattern: a match decodes to the sentinel's
// real JS value, anything else is returned as a raw BigInt — no generic
// NaN-box/number decode, so a small BigInt's bits never get misread.
//
// Reverting that wiring regressed BOTH: (1) `-m.get('x')` (assertion 4 below) via
// compile/index.js's `_resultNumeric` boundary-wrap gate wrongly trusting the
// optimistic default and skipping the i64 wrap entirely, and (2) `-m.get('x') ===
// -5n` (assertion 5) via emitStrictEq's REF_EQ_KINDS path no longer being reached at
// all. (`_resultNumeric`'s companion `_resultBigintSentinel` was already
// VT-independent per §13 — only `_resultNumeric` itself and emitStrictEq's dispatch
// had the gap.) BigInt retirement Slice 1: every shape in the 3 tests below stores a
// BigInt into a Map/dict (`m.set(k, 1n)`/`d[k]=1n`) — exactly the design's
// "collection" flow class (`d[k]=5n`/`map.set(k,5n)`, §4's table) — which now refuses
// to compile instead of materializing the value (boxed or raw) for a later unary op
// to observe.
test('Map: unary "-"/"~" on a .get() absent key decays to NUMBER NaN/-1, not a garbage bigint (audit-#8 P0-4 Part 3) — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => run(`const m = new Map(); m.set('x', 1n); return -m.get('missing')`)), /BigInt value at this collection/)
})
test('dict: unary "-"/"~" on a DYNAMIC-key absent read decays to NUMBER NaN/-1 (audit-#8 P0-4 Part 3, dict sibling) — BigInt-into-dict strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = (k1, k2) => { const d = {}; d[k1] = 1n; return -d[k2] }`)), /BigInt value at this collection/)
})
test('dict: unary "-" on a LITERAL-key absent read (already sound — not this bug, structural control) — BigInt-into-dict strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => run(`const d = {}; d['x'] = 1n; return -d['missing']`)), /BigInt value at this collection/)
})

// Slice 5 (presentKindUnboxed) repro 5 itself — the bare `m.get()`/`d[k]` read, no
// unary — closing the class this design named the whole audit campaign's last
// value-wrong family. Was KNOWN-FAIL: `m.set('x', 5n); export let f = () =>
// m.get('x')` returned the host `2.5e-323` (5n's raw i64 bits misread as an f64
// subnormal), not `5n`. BigInt retirement Slice 1: both tests below construct
// `m.set('x', 5n)`/`d[k1]=5n` — the "collection" flow class — which now refuses to
// compile (§4's table names this exact shape: "map.set(k, 5n)"/"d[k]=5n with an
// unresolvable key"). The whole export-boundary sentinel-lane machinery these tests
// exercised (Slice 5's own `_resultBigintSentinel`) has no remaining input to fire
// on — an unprovable BigInt never reaches a live value for it to decode.
test('Slice 5: bare Map/dict .get()/[] read materializes the true BigInt across the export boundary (repro 5, was KNOWN-FAIL) — BigInt-into-Map/dict strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('x', 5n); return m.get('x') }`, { jzify: true })), /BigInt value at this collection/)
  throws(() => withBigintStrict(() => jz(`export let f = (k1) => { const d = {}; d[k1] = 5n; return d[k1] }`, { jzify: true })), /BigInt value at this collection/)
})

// Negative controls (Slice 5): the mixed-kind-Map carve-out this pinned as
// "documented (unfixed)" is exactly the class Slice 1 eliminates at the root
// (same as test/data.js's audit-#11 P0-1 deletion) — `m.set('a', 5n)` alone
// refuses to compile before the mixed-kind question is ever reached. The
// statically-proven BigInt export negative control (no Map/dict involved at
// all) is unaffected — kept as-is.
test('Slice 5: negative controls — mixed-kind Map falls back to documented (unfixed) behavior; a statically-proven BigInt export is untouched', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = (k) => { const m = new Map(); m.set('a', 5n); m.set('b', 6); return m.get(k) }`, { jzify: true })), /BigInt value at this collection/)
  // A statically-proven BigInt export (no census, no Map/dict) keeps taking the
  // ORIGINAL unmarked BigInt result lane, unaffected by this retirement — structural
  // pin against the new diagnostic over-firing on an already-sound case.
  is(jz(`export let f = () => 5n`).exports.f(), 5n)
  is(jz(`export let f = () => -5n`).exports.f(), -5n)
})

// Slice 6 ("begin the presentVal opt-in model"): a NEW `presentVal` REP field
// (reps.js) rides analyze.js's decl/reassign producer, poison-disciplined like `val`
// itself (NOT a spread-merge boolean like `mayBeUndefined`) — the KIND-carrying
// generalization one hop past a direct census read. BigInt retirement Slice 1: same
// "collection" flow class as the Slice 5 tests above, one decl-hop further.
test('Slice 6: decl-hop present-key BigInt census read materializes the true BigInt across the export boundary (one hop past repro 5) — BigInt-into-Map/dict strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('a', 5n); let x = m.get('a'); return x }`, { jzify: true })), /BigInt value at this collection/)
  throws(() => withBigintStrict(() => jz(`export let f = (k) => { const d = {}; d[k] = 5n; let x = d[k]; return x }`, { jzify: true })), /BigInt value at this collection/)
})

// Negative control (Slice 6): the mixed-kind-Map carve-out is eliminated at
// the root, same as the Slice 5 negative control above.
test('Slice 6: negative control — decl-hop through a mixed-kind Map stays the documented (unfixed) Slice 5 gap — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('a', 5n); m.set('b', 6); let x = m.get('a'); return x }`, { jzify: true })), /BigInt value at this collection/)
})

// FIXED (§14 point 4, audit #10's own "JOINT runtime domain dispatch" finding):
// a present-key census-BIGINT value used in BINARY `+` with a NUMBER now throws
// the TypeError real JS gives for BigInt⊕Number mixing, instead of silently
// doing ordinary f64 addition on the raw i64-as-f64 carrier bits. `m.set('x',
// 5n)` refuses to compile before the runtime TypeError this test pinned is ever
// reached.
test('§14 point 4: present-key census-BIGINT + NUMBER throws TypeError (was: silent NUMBER garbage) — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('x', 5n); return m.get('x') + 1 }`, { jzify: true })), /BigInt value at this collection/)
})

// §14 point 4 full presence×domain matrix, all 9 ops, verified against real JS for
// every cell (differential, not hand-picked): a census-BIGINT Map with two keys, one
// op at a time, over all four (present, absent) × (present, absent) combinations,
// PLUS a present-key mix against a proven NUMBER literal (the original audit-#10
// repro's own shape). This is the audit's own named "core case" — `m.get(absent1) +
// m.get(absent2)` is NaN (both operands' ToNumeric is the Number NaN, no type
// mismatch to throw on), while `m.get(absent) + m.get(present5n)` throws (Number NaN
// vs a real BigInt IS a type mismatch) — the exact discrimination an operand-local
// guard cannot make, only a JOINT check evaluating both operands' actual runtime
// domains together can. BigInt retirement Slice 1: every cell of this matrix
// (both-present, both-absent, present+absent, census-mixed-with-literal) shares one
// precondition, `m.set('a'|'x', 6n)`, the "collection" flow class. All 9 ops now
// refuse to compile at that shared precondition, before any presence×domain
// distinction is ever reached — one throws() per op is enough to cover the class
// (looping the full matrix would just repeat the identical refusal).
test('§14 point 4: full presence×domain matrix over all 9 binary ops, differential against real JS — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  for (const op of ['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>'])
    throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('a', 6n); m.set('b', 3n); let x = m.get('a'); let y = m.get('b'); return x ${op} y }`, { jzify: true })), /BigInt value at this collection/, `${op}: refuses to compile`)
})

// Documented, accepted, PERMANENT carrier-doctrine gap (not fixed, per this design's
// own doctrine — bigintMixReject's own "0n's carrier is bit-identical to the number
// 0.0" exemption is the SAME class): the bitwise family's "both absent" cell
// ToInt32(NaN)=0 on both sides, giving the NUMBER 0 in real JS — but 0's raw i64/f64
// bit pattern is IDENTICAL to a genuine BigInt 0n's carrier, so the export lane (no
// sentinel exists or safely CAN exist for this specific value) cannot distinguish
// them and passes the bits through as a raw BigInt. The VALUE is numerically correct
// (0n == 0); only the TYPE tag is wrong. A real, documented divergence, not silently
// dropped — this codebase already accepts the identical ambiguity class elsewhere
// (0-literal BigInt/Number mixing). BigInt retirement Slice 1: same class as
// test/data.js's audit-#11 P0-1 (§7): a documented, "permanent," accepted
// carrier-collision wrongness class, eliminated at the root once `m.set('a', 6n)`
// itself refuses to compile.
test('§14 point 4: documented gap — bitwise both-absent decodes as BigInt 0n, not Number 0 (carrier collision, permanent) — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  for (const op of ['&', '|', '^', '<<', '>>'])
    throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('a', 6n); let x = m.get('m1'); let y = m.get('m2'); return x ${op} y }`, { jzify: true })), /BigInt value at this collection/, `${op}: refuses to compile`)
})

// AUDIT #10 BATTERY: the full repro set the audit named as live consequences
// of Slice 4's global VT promotion — composed expressions, container
// storage, kind-specific dispatch, String `+` inversion, BigInt joint
// dispatch. Every container is PRIMED with a same-kind write before the
// absent-key read (an empty census has no claim to promote in the first
// place, VT wired or not — priming is what actually exercises the bug
// class).
test('audit #10: composed expressions (ternary/&&/||/comma) around an absent census-NUMBER read are JS-correct with the census dormant', () => {
  const ternary = jz(`export let f = () => { const m = new Map(); m.set('present', 1); return (true ? m.get('missing') : 999) + 1 }`, { jzify: true }).exports.f
  is(ternary(), NaN, 'JS: (true ? undefined : 999) + 1 = NaN')
  const and = jz(`export let f = () => { const m = new Map(); m.set('present', 1); return (true && m.get('missing')) + 1 }`, { jzify: true }).exports.f
  is(and(), NaN, 'JS: (true && undefined) + 1 = NaN')
  const or = jz(`export let f = () => { const m = new Map(); m.set('present', 1); return (false || m.get('missing')) + 1 }`, { jzify: true }).exports.f
  is(or(), NaN, 'JS: (false || undefined) + 1 = NaN')
  const comma = jz(`export let f = () => { const m = new Map(); m.set('present', 1); let y = 0; return ((y = 1), m.get('missing')) + 1 }`, { jzify: true }).exports.f
  is(comma(), NaN, 'JS: (y=1, undefined) + 1 = NaN')
})
test('audit #10: container storage (array-literal index, object-literal prop) around an absent census read is JS-correct with the census dormant', () => {
  const arrIdx = jz(`export let f = () => { const m = new Map(); m.set('present', 1); return [m.get('missing'), 1][0] + 1 }`, { jzify: true }).exports.f
  is(arrIdx(), NaN, 'JS: [undefined, 1][0] + 1 = NaN')
  const objProp = jz(`export let f = () => { const m = new Map(); m.set('present', 1); return ({ x: m.get('missing') }).x + 1 }`, { jzify: true }).exports.f
  is(objProp(), NaN, 'JS: ({x: undefined}).x + 1 = NaN')
  const arrIdxStr = jz(`export let f = () => { const m = new Map(); m.set('present', 's'); return String([m.get('missing'), 1][0]) }`, { jzify: true }).exports.f
  is(arrIdxStr(), 'undefined')
  const objPropStr = jz(`export let f = () => { const m = new Map(); m.set('present', 's'); return String(({ x: m.get('missing') }).x) }`, { jzify: true }).exports.f
  is(objPropStr(), 'undefined')
})
test('audit #10: Array.isArray on an absent ARRAY-census read is JS-correct with the census dormant (was: TRUE)', () => {
  const f = jz(`export let f = () => { const m = new Map(); m.set('present', [1, 2]); return Array.isArray(m.get('missing')) }`, { jzify: true }).exports.f
  is(f(), false, 'JS: Array.isArray(undefined) = false — the audit-#10-live TRUE misfire is gone with the census dormant')
})
// FIXED (audit #10, this task): kind-specific member access / calls on a
// genuinely-undefined census read now get real ES TypeError semantics instead
// of a trap/garbage read/host-side dispatch Error. A real Error object (not a
// bare numeric code) is what makes `instanceof TypeError` true in an
// in-source catch (the tag+schema arm of the Error model, audit-#8 P0-2
// removed the numeric-code range arm as unsound) and what lets interop.js's
// decodeThrown resolve an uncaught throw to a real host TypeError — both
// paths already existed for a user's own `new TypeError()`, reused verbatim.
test('audit #10: kind-specific member access on a genuinely-undefined census read throws a real host-boundary TypeError', () => {
  const arrLen = jz(`export let f = () => { const m = new Map(); m.set('present', [1, 2]); return m.get('missing').length }`, { jzify: true }).exports.f
  let e1 = null; try { arrLen() } catch (e) { e1 = e }
  ok(e1 instanceof TypeError, "JS: TypeError reading 'length' off undefined (ARRAY census)")
  const call = jz(`export let f = () => { const m = new Map(); m.set('present', () => 1); return m.get('missing')() }`, { jzify: true }).exports.f
  let e2 = null; try { call() } catch (e) { e2 = e }
  ok(e2 instanceof TypeError, 'JS: TypeError — undefined is not a function (CLOSURE census)')
  const strLen = jz(`export let f = () => { const m = new Map(); m.set('present', 'hi'); return m.get('missing').length }`, { jzify: true }).exports.f
  let e3 = null; try { strLen() } catch (e) { e3 = e }
  ok(e3 instanceof TypeError, "JS: TypeError reading 'length' off undefined (STRING census)")
  const strSlice = jz(`export let f = () => { const m = new Map(); m.set('present', 'hi'); return m.get('missing').slice() }`, { jzify: true }).exports.f
  let e4 = null; try { strSlice() } catch (e) { e4 = e }
  ok(e4 instanceof TypeError, "JS: TypeError reading 'slice' off undefined (STRING census)")
  const numFixed = jz(`export let f = () => { const m = new Map(); m.set('present', 1); return m.get('missing').toFixed(2) }`, { jzify: true }).exports.f
  let e5 = null; try { numFixed() } catch (e) { e5 = e }
  ok(e5 instanceof TypeError, "JS: TypeError reading 'toFixed' off undefined (NUMBER census)")
})
// A member access throws where the source has no call or `throw`: a computed
// key the program's toString converts (ToPropertyKey), and a store of a RegExp
// accessor's name, which has no setter.
test('try: a key conversion or a RegExp accessor store throws into the catch', () => {
  const SRC = `const bad = { toString() { throw 5 } }
  export const store = () => { const o = { a: 1 }; try { o[bad] = 1; return 0 } catch (e) { return e } }
  export const read = () => { const o = { a: 1 }; let t = 0; try { t = o[bad] } catch (e) { t = e } return t }
  export const index = () => { const a = [1, 2]; let t = 0; try { t = a[bad] } catch (e) { t = e } return t }
  export const accessor = (k) => { const r = /b/i; let t = 0; try { r[k] = 1 } catch (e) { t = e instanceof TypeError ? 1 : 2 } return t }
  export const named = () => { const r = /b/i; let t = 0; try { r.source = 'c' } catch (e) { t = 1 } return t }
  export const update = (k) => { const r = /b/i; let t = 0; try { r[k]++ } catch (e) { t = 1 } return t }
  export const writable = () => { const r = /b/g; let t = 0; try { r.lastIndex = 3; t = r.lastIndex } catch (e) { t = -1 } return t }`
  const host = oracle(SRC)
  for (const optimize of levels(0, 2, 3)) {
    const ex = jz(SRC, { optimize }).exports
    for (const name of ['store', 'read', 'index', 'named', 'writable']) is(ex[name](), host[name](), `O${optimize}: ${name}`)
    for (const key of ['source', 'flags', 'global']) {
      is(ex.accessor(key), host.accessor(key), `O${optimize}: store of ${key}`)
      is(ex.update(key), host.update(key), `O${optimize}: update of ${key}`)
    }
  }
  const plain = compile(`export const f = (n) => { const a = [1, 2, 3, 4]; let s = 0; try { for (let i = 0; i < n; i++) s += a[i & 3] } catch (e) { s = -1 } return s }`, { optimize: 2, wat: true })
  ok(!plain.includes('try_table'), 'a numeric index into an array that cannot throw drops the catch')
})

test('audit #10: the same nullish-receiver checks are catchable IN-WASM, e instanceof TypeError', () => {
  const arrLen = jz(`export let f = () => { const m = new Map(); m.set('present', [1, 2]); try { m.get('missing').length; return false } catch (e) { return e instanceof TypeError } }`, { jzify: true }).exports.f
  is(arrLen(), true, 'catch(e){ e instanceof TypeError } — ARRAY census .length')
  const call = jz(`export let f = () => { const m = new Map(); m.set('present', () => 1); try { m.get('missing')(); return false } catch (e) { return e instanceof TypeError } }`, { jzify: true }).exports.f
  is(call(), true, 'catch(e){ e instanceof TypeError } — CLOSURE census call')
  const strLen = jz(`export let f = () => { const m = new Map(); m.set('present', 'hi'); try { m.get('missing').length; return false } catch (e) { return e instanceof TypeError } }`, { jzify: true }).exports.f
  is(strLen(), true, 'catch(e){ e instanceof TypeError } — STRING census .length')
  const strSlice = jz(`export let f = () => { const m = new Map(); m.set('present', 'hi'); try { m.get('missing').slice(); return false } catch (e) { return e instanceof TypeError } }`, { jzify: true }).exports.f
  is(strSlice(), true, 'catch(e){ e instanceof TypeError } — STRING census .slice()')
  const numFixed = jz(`export let f = () => { const m = new Map(); m.set('present', 1); try { m.get('missing').toFixed(2); return false } catch (e) { return e instanceof TypeError } }`, { jzify: true }).exports.f
  is(numFixed(), true, 'catch(e){ e instanceof TypeError } — NUMBER census .toFixed()')
})
test('audit #10: proven (non-census, statically-typed) receivers are unaffected — no trap, no throw, ordinary JS result', () => {
  const arr = jz(`export let f = () => { const a = [1, 2, 3]; return a.length }`, { jzify: true }).exports.f
  is(arr(), 3, 'a proven ARRAY receiver still reads .length directly, no guard')
  const clo = jz(`export let f = () => { const c = () => 42; return c() }`, { jzify: true }).exports.f
  is(clo(), 42, 'a proven, directly-bound closure call is unaffected')
  const str = jz(`export let f = () => { const s = 'hello'; return s.slice(1) }`, { jzify: true }).exports.f
  is(str(), 'ello', 'a proven STRING receiver still dispatches .slice() directly')
  const num = jz(`export let f = () => { const n = 3.14159; return n.toFixed(2) }`, { jzify: true }).exports.f
  is(num(), '3.14', 'a proven NUMBER receiver still dispatches .toFixed() directly')
})
// audit-#11 P0-3: the five nullish-receiver checks above were themselves
// gated on host:'wasi' being run via env-only (`test:wasi`'s JZ_TEST_HOST
// default), a real but indirect pin — explicit host:'wasi' compiles here so
// the parity holds regardless of how the suite is invoked. Root cause:
// externalMethodFallback (src/compile/emit.js, TOTAL last-resort strategy for
// method calls) had its own `!ctx.transform.targetProfile.envImports` early
// return (the wasi-no-`__ext_call` no-op) BEFORE the audit-#10 isNullish
// check a few lines below it — under host:'wasi' (envImports always false)
// that return fired on EVERY call reaching this fallback, so the check was
// dead code for that host alone; `m.get('missing').toFixed(2)` read
// `undefined` under wasi while the identical js-host build correctly threw.
// RequireObjectCoercible precedes any dispatch-strategy choice (ES 13.3).
test('audit #11 P0-3: js/wasi host parity — the five nullish-receiver TypeError checks hold under host:wasi too', () => {
  const src = {
    length: `export let f = () => { const m = new Map(); m.set('present', [1, 2]); return m.get('missing').length }`,
    stringLength: `export let f = () => { const m = new Map(); m.set('present', 'hi'); return m.get('missing').length }`,
    slice: `export let f = () => { const m = new Map(); m.set('present', 'hi'); return m.get('missing').slice() }`,
    toFixed: `export let f = () => { const m = new Map(); m.set('present', 1); return m.get('missing').toFixed(2) }`,
    call: `export let f = () => { const m = new Map(); m.set('present', () => 1); return m.get('missing')() }`,
  }
  for (const [name, code] of Object.entries(src)) {
    for (const host of ['js', 'wasi']) {
      const f = jz(code, { jzify: true, host }).exports.f
      let e = null; try { f() } catch (err) { e = err }
      ok(e instanceof TypeError, `${name} (host:${host}) throws real TypeError`)
    }
  }
})
test('audit #11 P0-3: in-wasm catch parity under host:wasi — e instanceof TypeError for all five families', () => {
  const src = {
    length: `export let f = () => { const m = new Map(); m.set('present', [1, 2]); try { m.get('missing').length; return false } catch (e) { return e instanceof TypeError } }`,
    slice: `export let f = () => { const m = new Map(); m.set('present', 'hi'); try { m.get('missing').slice(); return false } catch (e) { return e instanceof TypeError } }`,
    toFixed: `export let f = () => { const m = new Map(); m.set('present', 1); try { m.get('missing').toFixed(2); return false } catch (e) { return e instanceof TypeError } }`,
    call: `export let f = () => { const m = new Map(); m.set('present', () => 1); try { m.get('missing')(); return false } catch (e) { return e instanceof TypeError } }`,
  }
  for (const [name, code] of Object.entries(src)) {
    const f = jz(code, { jzify: true, host: 'wasi' }).exports.f
    is(f(), true, `${name} (host:wasi) in-wasm catch sees instanceof TypeError`)
  }
})
test('audit #10: String `+` inversion — a STRING-census absent read through `+` is JS-correct with the census dormant (was: static concat "undefined1")', () => {
  const present = jz(`export let f = () => { const m = new Map(); m.set('a', 'x'); return m.get('a') + 1 }`, { jzify: true }).exports.f
  is(present(), 'x1', 'present-key STRING `+` NUMBER still concatenates (unaffected — a real STRING value, not a maybeUndefined coercion)')
  const absent = jz(`export let f = () => { const m = new Map(); m.set('a', 'x'); return m.get('missing') + 1 }`, { jzify: true }).exports.f
  is(absent(), NaN, 'JS: undefined + 1 = NaN, not "undefined1" — the audit-#10-live STATIC-concat-branch misfire is gone with the census dormant')
})
// FIXED (audit-#10 Error-bundle finding-1, 2026-08-04): was a compile-time
// CRASH (module/object.js:535's Object.assign, `internal: stdlib
// '__arr_set_idx_ptr' was requested but never registered`) — a literal `new
// TypeError('x')` used directly as Object.assign's TARGET (never bound to a
// name first) fell through `resolveSchema` unrecognized, routing into
// `emitObjectAssignDynamic`'s dynamic path, which never pulls the `array`
// module its own `__dyn_set` dependency needs.
test('Object.assign onto a literal (unbound) Error instance mutates it in place, preserving instanceof (was KNOWN-FAIL, audit #10)', () => {
  const f = jz(`export let main = () => { const e = Object.assign(new TypeError('x'), {message: 'y'}); return e instanceof TypeError }`, { jzify: true }).exports.main
  is(f(), true, 'JS: true — Object.assign returns its target unchanged in class/identity')
  const g = jz(`export let main = () => Object.assign(new TypeError('x'), {message: 'y'}).message`, { jzify: true }).exports.main
  is(g(), 'y', 'the message slot was actually overwritten')
})

// Slice 3: the chokepoint-sweep completion — bigintMixReject (emit.js, the
// compile-time BigInt/Number literal-mix TypeError check) and the `+`
// STRING-concat raw fast path now also consult censusMaybeUndefined (the SAME
// predicate every other chokepoint in this file already asks), the two gaps
// the design names as NEVER covered by the original chokepoint list.
// `bigintMixReject` needs `valTypeOf(a) === VAL.BIGINT` to even ask the
// census question, but VT['()']'s own `.get()` dispatch (kind.js, ~line 730
// "NO `.get` short-circuit here") never promotes a Map/dict read to an exact
// kind — so `valTypeOf` on a census-shaped node (direct or via a
// mayBeUndefined-flagged bare name, whose `val` Slice 1/2 confirmed never
// settles either) stays null, and `aBig`/`bBig` are false regardless of this
// fix. Both fixes are representationally correct and become load-bearing the
// moment Slice 4 (VT re-enablement, §5) lands — pinned here as negative
// controls (genuine BigInt-mix / genuine STRING-concat behavior unchanged) so
// a regression in EITHER surfaces now, not silently at Slice 4.
test('Slice 3: bigintMixReject / `+` STRING-concat — negative controls (fix is representationally live, behaviorally inert pre-Slice-4)', () => {
  // genuine BigInt/Number literal mix still throws (bigintMixReject unaffected
  // for a PROVEN, non-census BIGINT operand — the new guard only excuses a
  // may-be-undefined claim, never a real one).
  let threw = false
  try { run(`return 1n + 1`) } catch (e) { threw = true }
  is(threw, true)
  // genuine BigInt + BigInt still adds normally (no false-positive reject).
  is(run(`return 1n + 2n`), 3n)
  // genuine proven-STRING + STRING concat still takes the raw fast path (no
  // spurious __to_str detour for an ordinary, non-census string operand).
  is(run(`const s = 'a'; const t = 'b'; return s + t`), 'ab')
  is(run(`let s = 'x'; s += 'y'; return s`), 'xy')
})

// Pinned here as a REGRESSION GUARD at this exact hop shape
// (decl/param/capture), not a red→green flip — verified red→green only
// means something once VT re-enables (Slice 4) and an exact kind claim
// starts riding these same hops.
test('Slice 3: decl/param/capture-hop arithmetic already JS-correct (regression pin, not a Slice-3 flip)', () => {
  const declMinus = jz(`export let f = (k) => { const m = new Map(); m.set('a', 1); let x = m.get(k); return x - 1 }`, { jzify: true }).exports.f
  is(declMinus('missing'), NaN)
  is(declMinus('a'), 0)
  const paramMinus = jz(`
    const g = (v) => v - 1
    export let f = (k) => { const m = new Map(); m.set('a', 1); return g(m.get(k)) }
  `, { jzify: true }).exports.f
  is(paramMinus('missing'), NaN)
  is(paramMinus('a'), 0)
  const captureMinus = jz(`export let f = (k) => { const m = new Map(); m.set('a', 1); let x = m.get(k); const h = () => x - 1; return h() }`, { jzify: true }).exports.f
  is(captureMinus('missing'), NaN)
  is(captureMinus('a'), 0)
})

// FIXED (audit, 2026-08): was KNOWN-FAIL — `const g = (v) => v + 1` called with a Map
// absent-key argument through a SEPARATE (non-inlined) function returned `undefined`
// instead of `NaN`.
test('single-call-site "+" param-hop: absent Map key through a separate callee is JS-correct (regression pin, was KNOWN-FAIL)', () => {
  const paramPlus = jz(`
    const g = (v) => v + 1
    export let f = (k) => { const m = new Map(); m.set('a', 1); return g(m.get(k)) }
  `, { jzify: true }).exports.f
  is(paramPlus('missing'), NaN)   // JS: undefined + 1 === NaN
  is(paramPlus('a'), 2)           // present-key stays correct
})

// Sibling sweep for the SAME foldStrDispatchF64/pureFuncMap fix (audit, 2026-08):
// every carrier-domain producer feeding the identical single-call-site "+"
// param-hop guard shape, not just Map.get.
test('single-call-site "+" param-hop: sibling carrier-domain producers (regression pins)', () => {
  // dict (not Map) absent key
  is(jz(`
    const g = (v) => v + 1
    export let f = (k) => { const d = {}; d['a'] = 1; return g(d[k]) }
  `, { jzify: true }).exports.f('missing'), NaN)
  // two-hop param chain (g -> h, both single-call-site)
  is(jz(`
    const h = (v) => v + 1
    const g = (v) => h(v)
    export let f = (k) => { const m = new Map(); m.set('a', 1); return g(m.get(k)) }
  `, { jzify: true }).exports.f('missing'), NaN)
  // param used inside the callee's OWN loop, not just a leaf expression
  is(jz(`
    const g = (v) => { let s = 0; for (let i = 0; i < 3; i++) { s = s + v }; return s }
    export let f = (k) => { const m = new Map(); m.set('a', 1); return g(m.get(k)) }
  `, { jzify: true }).exports.f('missing'), NaN)
  // out-of-bounds array read
  is(jz(`
    const g = (v) => v + 1
    export let f = (k) => { const a = [1, 2, 3]; return g(a[k]) }
  `, { jzify: true }).exports.f(10), NaN)
})

// Slice 4 (VT re-enablement) — dictValueKindOf/mapValueKindOf wired back
// into VT['[]']/VT['.']/VT['()']. §5 criterion 1's own acceptance shape: a
// census claim reaching a NON-chokepoint consumer through 2+ hops (decl →
// arg → return → use), not just the single-hop repros earlier slices pinned.
//
// REVERTED (audit #10, §14 — the four "Slice 4" pins below): VT['[]']/
// ['.']/['()']'s exact-kind promotion is dormant again, same reason as this
// file's audit-#9-era "RENAMED"/"RE-RENAMED" pins above. Kept exactly as
// written and STILL GREEN — every assertion here is a JS-VALUE correctness
// pin, not a WAT-codegen-shape pin, and the generic dynamic dispatch path
// (the only path live once the census stops claiming an exact kind) already
// produces the correct value for all four shapes — the audit's own finding,
// re-confirmed: "the generic dynamic paths handle it, that's been true at
// every prior disable."
test('Slice 4: multi-hop (decl -> call-arg -> return -> use) arithmetic stays JS-correct', () => {
  const f = jz(`
    const inner = (v) => v
    const relay = (v) => inner(v)
    export let f = (k) => {
      const m = new Map(); m.set('a', 1)
      let x = m.get(k)
      let y = relay(x)
      return y + 1
    }
  `, { jzify: true }).exports.f
  is(f('missing'), NaN)
  is(f('a'), 2)
})

// Slice 4 IDENTITY-fold acceptance, live for the first time (Slices 1-3 were
// representationally complete but inert here per their own honest-boundary
// notes — `val` never settled non-null at any hop while VT stayed dormant).
test('Slice 4: decl/param/capture-hop identity compare (`=== undefined`) on a census-traced bare name', () => {
  const decl = jz(`export let f = (k) => { const m = new Map(); m.set('a', 1); let x = m.get(k); return x === undefined ? 1 : 0 }`, { jzify: true }).exports.f
  is(decl('missing'), 1)
  is(decl('a'), 0)
  const param = jz(`
    const g = (v) => v === undefined ? 1 : 0
    export let f = (k) => { const m = new Map(); m.set('a', 1); return g(m.get(k)) }
  `, { jzify: true }).exports.f
  is(param('missing'), 1)
  is(param('a'), 0)
  const capture = jz(`export let f = (k) => { const m = new Map(); m.set('a', 1); let x = m.get(k); const h = () => x === undefined ? 1 : 0; return h() }`, { jzify: true }).exports.f
  is(capture('missing'), 1)
  is(capture('a'), 0)
})

// Slice 4 gap found LIVE while walking §5 criterion 3's chokepoint-composition
// check (kind.js `callResultMayBeUndefinedKind`, new): a call to a
// non-inlined user function whose whole-program return-kind fixpoint
// (narrow.js narrowValResults, Slice 2) settled BOTH a definite `valResult`
// kind AND `valResultMayBeUndefined` is a census fact one call-hop removed.
// Before this fix, `g(k) === undefined` constant-folded to the SAME wrong
// boolean for a present AND an absent key (kind-traits.js calleeValType
// returns `f.valResult` with no accompanying mayBeUndefined signal, and
// nothing consulted `valResultMayBeUndefined` — it existed only for
// ctx.inspect, per reps.js's own doc comment). `g` must NOT be a
// single-expression arrow here — those inline before this check ever runs,
// which is exactly why this class survived the multi-hop test above
// unnoticed (relay/inner there both got inlined into a direct `.get()` node).
test('Slice 4: call-result identity compare (`g(k) === undefined`) through a non-inlined callee (regression pin, found live)', () => {
  const f = jz(`
    const m = new Map(); m.set('a', 1)
    const g = (k) => { let s = 0; for (let i = 0; i < 1; i++) s = s + i; return m.get(k) }
    export let f = (k) => g(k) === undefined ? 1 : 0
  `, { jzify: true }).exports.f
  is(f('missing'), 1)
  is(f('a'), 0)
})

// Slice 4 gap #2, found live continuing the SAME investigation: the
// ARITHMETIC sibling of the identity-fold gap above. `g(k) + 1` through a
// non-inlined callee whose result may be undefined silently returned JS
// `undefined` instead of `NaN` (ir.js toNumF64's `vt === VAL.NUMBER &&
// censusMaybeUndefined(node)` gate, :999-1012 — calleeValType already
// trusted `f.valResult` unconditionally; the fix above made
// censusMaybeUndefined see the call-result claim, but toNumF64's own
// `coerceNullishToNum` wrapper wasn't reachable through it yet either).
test('Slice 4: call-result arithmetic (`g(k) + 1`) through a non-inlined callee is JS-correct (regression pin, found live)', () => {
  const f = jz(`
    const m = new Map(); m.set('a', 1)
    const g = (k) => { let s = 0; for (let i = 0; i < 1; i++) s = s + i; return m.get(k) }
    export let f = (k) => g(k) + 1
  `, { jzify: true }).exports.f
  is(f('missing'), NaN)
  is(f('a'), 2)
})

// Slice 4 SOUNDNESS regression found and fixed while landing the two pins
// above: `coerceNullishToNum` (ir.js) is documented as requiring its input be
// side-effect-free — true for the ORIGINAL dict/Map-read and bare-name census
// arms (a pure read), but the NEW call-result arm can carry a genuinely
// side-effecting call (a captured-mutation counter, here). Before the fix
// (hoist into a temp before coerceNullishToNum's triplicating cloneIR, ir.js
// toNumF64), `g(k) + 1` where `g` mutates a captured local as a side effect
// ran `g` THREE TIMES instead of once — count/total-calls came out at 3x the
// correct value.
test('Slice 4: call-result arithmetic does not triplicate a captured-mutation side effect (soundness regression pin)', () => {
  const f = jz(`
    export const main = (k) => {
      let count = 0
      const xs = [1, 2, 3, 4, 5]
      const at = (i) => { count = count + 1; return xs[i] }
      let s = 0
      for (let i = 0; i < xs.length; i++) s += at(i)
      return s * 1000 + count
    }
  `, { jzify: true }).exports.main
  is(f(0), 15005, 's=15 (sum of xs), count=5 (one increment per call) — not 15015 (count tripled)')
})

// Slice 7 ("widen the opt-in consumer chokepoints"): the
// arithmetic/coercion chokepoints (ir.js toNumF64, emit.js's binary `+`
// BigInt dispatch) gated on `valTypeOf(node)` FIRST and never saw a
// decl/direct census claim (`vt` stays permanently null for this shape,
// §14 point 3) — widened to also consult
// `censusMaybeUndefinedKind`/`presentVal` directly, the SAME discipline
// `nullableOperand`/`bigIntOperand`/`bigIntUnary` already had (found,
// while landing this slice, to NOT need widening — they already call the
// census predicate unconditionally, never gated on `vt` first).
//
// BigInt retirement Slice 1: every shape below shares the "collection" precondition
// `m.set(k, 5n)`/`d[k]=5n`.
test('Slice 7: decl-hop binary `+` between two present-key BigInt census reads crosses the export boundary correctly (was garbage NUMBER) — BigInt-into-Map/dict strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('a', 5n); m.set('b', 3n); let x = m.get('a'); let y = m.get('b'); return x + y }`, { jzify: true })), /BigInt value at this collection/)
  throws(() => withBigintStrict(() => jz(`export let f = (k, j) => { const d = {}; d[k] = 5n; d[j] = 3n; let x = d[k]; let y = d[j]; return x + y }`, { jzify: true })), /BigInt value at this collection/)
})

// Negative controls (Slice 7): a single census-BigInt operand paired with a
// PROVEN (non-census) side shares the same "collection" precondition. The
// genuine literal BigInt/Number mix (bigintMixReject, arithmetic-core, a
// different mechanism) and genuine BigInt+BigInt arithmetic (no Map/dict
// involved at all) are unaffected — kept as-is.
test('Slice 7: negative controls — single-proven-side BigInt mixes and genuine literal mixes are unaffected', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('a', 5n); let x = m.get('a'); return x + 3n }`, { jzify: true })), /BigInt value at this collection/)
  let threw = false
  try { jz('export let f = () => { return 1n + 1 }', { jzify: true }) } catch (e) { threw = true }
  ok(threw, 'genuine BigInt/Number literal mix still throws at compile time')
  is(jz('export let f = () => { return 1n + 2n }', { jzify: true }).exports.f(), 3n, 'genuine BigInt+BigInt (no census involved) unaffected')
})

//   (b-param) remains pinned below, unchanged, its own separate reason:
//       architecturally out of reach of ANY static-proof mechanism — an unboxed
//       dynamic export param crossing the JS↔wasm boundary has no runtime tag
//       distinguishing "raw BigInt carrier" from "a genuinely tiny subnormal float
//       the program computed" (interop.js's own `bits`/`i64ToF64` doc comments), so
//       disambiguating it needs NEW boxing infrastructure at the boundary (§6's
//       presentKindUnboxed/bigintBoxed producer gap), not a runtime-dispatch fix —
//       §14 point 4's own subnormal-magnitude heuristic (the SAME one `typeof x ===
//       'bigint'` uses) is exactly the tool `bigIntJointDispatch` reuses for a param
//       mixed with a PROVEN BigInt (see the FIXED test further below) — but two
//       ZERO-evidence params paired together have no side to prove ANY bigint
//       evidence in the first place, so the joint dispatch never even activates (by
//       design — §14 point 4's own "only emits where the static analysis says domains
//       CAN mix" scope). BigInt retirement Slice 1: same "collection" precondition
//       (`m.set('a', 6n)`) as the §14 point 4 tests above.
test('§14 point 4 FIXED: the 9-op census-BigInt sub-case now crosses the export boundary as a real bigint (was: number) — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  for (const op of ['-', '*', '/', '%', '&'])
    throws(() => withBigintStrict(() => jz(`export let f = () => { const m = new Map(); m.set('a', 6n); m.set('b', 3n); let x = m.get('a'); let y = m.get('b'); return x ${op} y }`, { jzify: true })), /BigInt value at this collection/, `${op}: refuses to compile`)
})
test('zero-evidence host BigInt REJECTS at the wrapper (phase-c C4b correct-or-reject; was KNOWN-FAIL silent misdecode)', () => {
  // A plain, zero-evidence exported param pair is architecturally out of
  // reach of any static proof (see the block comment above) — the old
  // behavior silently misdecoded (returned a number where JS says 2n). The
  // ratified policy is correct-or-reject: the interop wrapper now throws a
  // typed error naming both remedies. An export handed out as the module's own
  // function (interop.js `asItIs`, as `f` is here) refuses as the engine refuses
  // `5n - 3`, a TypeError (the owner's ruling of 2026-12-02); the wrapper's
  // refusal is pinned on an export the host converts (the unread slot).
  const plainSub = jz('export let f = (a, b) => a - b', { jzify: true }).exports.f
  throws(() => plainSub(5n, 3n), TypeError, 'zero-evidence BigInt ingress refuses loudly instead of silently misdecoding')
  const wrappedSub = jz('export let f = (a, b, unread) => a - b', { jzify: true }).exports.f
  throws(() => wrappedSub(5n, 3n), /BigInt argument at param 0 of f\(\) has no BigInt evidence/,
    'and by name where the host converts the arguments')
})

test('host BigInt arithmetic evidence selects a tagged export parameter', () => {
  if (onKernel()) return
  const td = new TextDecoder()
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    for (const src of ['export let f = n => n * 2n', `export let f = n => typeof n === 'bigint'`]) {
      const { module, exports: { f } } = jz(src, { optimize })
      const sections = WebAssembly.Module.customSections(module, 'jz:hostabi')
      ok(sections.length, `BigInt evidence publishes a boundary O${optimize}`)
      const entry = JSON.parse(td.decode(sections[0])).find(e => e.name === 'f')
      ok(entry.tag.includes(0), 'arithmetic and typeof both use tagged ingress')
      const ref = oracle(src).f
      for (const n of [0n, 5n, -7n, 5n]) is(f(n), ref(n))
      if (src.includes('*')) {
        throws(() => f(5), TypeError, 'Number does not silently enter BigInt arithmetic')
        is(f(5n), 10n, 'a valid call still works after rejection')
      } else is(f(5), false)
    }
  }
})

test('phase-c C4b (2): tagged (evidenced) BigInt param accepts plain bigint via the box path and computes correctly', () => {
  // Result asserted via comparison, not a raw
  // returned bigint: a Number/BigInt-MIXED ternary RESULT has its own
  // pre-existing, UNRELATED egress gap. That's an EGRESS concern — this task
  // redesigns INGRESS only — so the pin below keeps the mixed value fully
  // wasm-internal and crosses only an unambiguous boolean, sidestepping it.
  const { exports: e } = jz(`
    export let check = value => typeof value === 'bigint'
    export let math = value => typeof value === 'bigint' ? value * 3n === 15n : value * 3 === 15
  `, { jzify: true })
  is(e.check(5n), true)
  is(e.check(2), false)
  is(e.math(5n), true, 'tagged BigInt ingress unboxes in wasm and computes correctly')
  is(e.math(5), true, 'the Number arm is unaffected')
  is(e.math(2), false, 'wrong magnitude correctly rejected (not a vacuous true)')
})

// (3) zero-evidence FIXED param rejects: the pre-existing test immediately above this block.

test('phase-c C4b (4) NEW: zero-evidence REST BigInt argument REJECTS — audit P0 #2, was silent decimal-string stringify', () => {
  // Before this fix, interop.js's rest path bypassed i64Arg entirely:
  // `mem.Array(args.slice(fixed))` ran every element through mem.wrapVal,
  // which turned a plain bigint into a decimal STRING
  // (`mem.String(v.toString())`) — silent-wrong, the worst class: no error,
  // a numeric consumer silently received a string instead of a computed
  // value or a thrown error.
  const f = jz('export let f = (...args) => args.length', { jzify: true }).exports.f
  is(f(1, 2, 3), 3, 'sanity: ordinary rest args unaffected')
  throws(() => f(5n, 3n), /BigInt argument in the rest arguments of f\(\) has no BigInt evidence/,
    'a zero-evidence BigInt rest element refuses loudly instead of silently stringifying')
})

test('a rest parameter takes the host\'s BigInts, as its fixed siblings do, in a program that holds BigInts', () => {
  const f = jz(`
    export let f = (flag, ...args) => { if (typeof flag === 'bigint') return flag; return args.length }
  `, { jzify: true }).exports.f
  is(f(1, 2, 3), 2, 'sanity: fixed+rest split unaffected')
  is(f(5n), 5n, 'the FIXED param, evidenced, tags and computes correctly')
  // NEGATIVE tagged FIXED param (interop.js isBox fix, test/inference.js):
  // a raw negative host BigInt's two's-complement sign-extension used to
  // collide with isBox's sign-blind mask, so this exact box-then-passthrough
  // shape read back a garbage/zero value instead of the round-tripped -5n.
  is(f(-5n), -5n, 'the FIXED param, evidenced, tags and round-trips a NEGATIVE BigInt correctly too')
  is(f(1, 5n), 1)
  for (const src of ['export let f = (...xs) => xs.map((x) => typeof x + String(x)).join(); export let g = () => 1n', 'export let f = (a, ...xs) => { let s = 0n; for (const x of xs) s += x; return String(s) + a }',
    'export let f = (...xs) => { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s }; export let g = () => 1n']) for (const optimize of levels(0, 2, 'size', 3)) {
    const got = jz(src, { optimize }).exports.f, want = oracle(src).f, answer = (f, args) => { try { return f(...args) } catch (e) { return e.name } }
    for (const args of [[], [1n], [5n, -7n, 0x7ffa8000ffff1000n], [1, 2n, 3], [2n, 'x', true, null, 4.5], [1, 2, 3]]) is(answer(got, args), answer(want, args), `${src}, ${args.length} arguments, O${optimize}`)
  }
})

// Native BigInt operator functions (no `eval` — this repo's own errors.js pins
// `eval` as a prohibited construct in COMPILED source; using it here to
// compute an expected value in the TEST HARNESS is a different concern, but
// explicit functions keep the oracle unambiguous either way).
const BIGINT_OP = {
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b,
  '/': (a, b) => a / b, '%': (a, b) => a % b,
  '&': (a, b) => a & b, '|': (a, b) => a | b, '^': (a, b) => a ^ b,
  '<<': (a, b) => a << b, '>>': (a, b) => a >> b,
}

test('round-7: local BigInt() decls through every binary arithmetic/bitwise op cross the export boundary correctly', () => {
  const ops = ['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>']
  // (one build an operator, a fresh instance a call)
  const built = Object.fromEntries(ops.map(op => [op, jzWat(`export let f = (v, w) => { let x = BigInt(v); let y = BigInt(w); return x ${op} y }`, { jzify: true })]))
  const two = (op, v, w) => built[op].fresh().exports.f(v, w)
  for (const op of ops) {
    const got = two(op, 6, 3)
    const want = BIGINT_OP[op](6n, 3n)
    is(got, want, `${op}: 6n ${op} 3n`)
    is(typeof got, 'bigint', `${op}: result is a real bigint`)
  }
  // Negative operands (sign-sensitive: division truncation, arithmetic right
  // shift, two's-complement bitwise) — the class the plain small-positive
  // pins above can't distinguish from a lucky subnormal-arithmetic coincidence.
  for (const op of ops) is(two(op, -7, 2), BIGINT_OP[op](-7n, 2n), `${op}: negative operand`)
  // `/` truncates TOWARD ZERO per BigInt division (ES2024 6.1.6.2.4), not
  // floor — the class that would silently disagree with Math.floor semantics.
  is(two('/', -7, 2), -3n, 'BigInt / truncates toward zero: -7n/2n === -3n, not -4n (floor)')
  is(two('/', 7, -2), -3n, 'BigInt / truncates toward zero: 7n/-2n === -3n, not -4n')
})

// round-7: `<<`/`>>` NEGATIVE shift amount — ES2024 13.2.9/13.2.10
// BigInt::leftShift/rightShift flip DIRECTION on a negative shift count (`x <<
// -3n` === `x >> 3n`, exactly), unlike Number `<<`/`>>` (ToInt32 & 31, no
// direction flip) or WASM's native i64.shl/i64.shr_s (shift count mod 64, also
// no sign awareness — a naive port silently wraps `-3` to a 61-bit
// wrong-direction shift).
test('round-7: BigInt `<<`/`>>` flips direction on a negative shift amount (JS spec 13.2.9/13.2.10)', () => {
  const shift = (op, v, w) => jz(`export let f = (v, w) => { let x = BigInt(v); let y = BigInt(w); return x ${op} y }`,
    { jzify: true }).exports.f(v, w)
  is(shift('<<', 6, -3), 6n << -3n); is(shift('<<', 6, -3), 0n)
  is(shift('>>', 6, -3), 6n >> -3n); is(shift('>>', 6, -3), 48n)
  is(shift('<<', -6, -3), -6n << -3n); is(shift('<<', -6, -3), -1n)
  is(shift('>>', -6, -3), -6n >> -3n); is(shift('>>', -6, -3), -48n)
  // `<<=`/`>>=` compound-assign shares the identical binary-op fix (emit.js).
  const compound = (op, v, w) => jz(`export let f = (v, w) => { let x = BigInt(v); x ${op} BigInt(w); return x }`,
    { jzify: true }).exports.f(v, w)
  is(compound('<<=', 6, -3), 0n); is(compound('>>=', 6, -3), 48n)
})

// round-7: comparisons (`<` `>` `<=` `>=`) over locally-proven-BigInt operands
// — verified, not assumed, per this fix's own sweep discipline. Already
// correct at HEAD (VT.bool/CMP_OPS ignore operand kind entirely — always
// VAL.BOOL — so there was never a static-claim gap here); pinned so a future
// change can't regress it silently.
test('round-7: comparisons over local BigInt() decls are (and stay) JS-correct', () => {
  const cmp = (op, v, w) => jz(`export let f = (v, w) => { let x = BigInt(v); let y = BigInt(w); return x ${op} y }`,
    { jzify: true }).exports.f(v, w)
  const CMP_OP = { '<': (a, b) => a < b, '>': (a, b) => a > b, '<=': (a, b) => a <= b, '>=': (a, b) => a >= b }
  for (const [op, v, w] of [['<', 5, 2], ['<', 2, 5], ['<', 5, 5], ['>', -5, 2], ['<=', 5, 5], ['>=', -5, -2]])
    is(cmp(op, v, w), CMP_OP[op](BigInt(v), BigInt(w)), `${op} ${v} ${w}`)
})

// FIXED (§14 point 4, audit #10): real JS throws TypeError mixing BigInt and
// Number in arithmetic (ES2024 6.1.6.2.20 step 6, "Type(lnum) is not
// Type(rnum)") — `bigintMixReject` (emit.js) already implemented this
// correctly at COMPILE TIME for a provable mix (one side a genuine BigInt, the
// other a numeric LITERAL — see the negative-controls test above), but had no
// RUNTIME check at all for a proven-BigInt side paired with a genuinely
// dynamic (zero-evidence) other operand. Fixed by
// `bigIntDomainsCanMix`/`bigIntJointDispatch` (emit.js): a proven-BigInt side
// paired with an UNRESOLVED other operand now runs the SAME runtime magnitude
// heuristic `typeof x === 'bigint'` already uses (finite, nonzero, subnormal
// abs) on the unresolved side — `w`'s raw bits (a genuine small Number, 2.0)
// are NOT subnormal-shaped, so the joint check correctly resolves a domain
// mismatch and throws, matching real JS.
test('§14 point 4 FIXED: a proven-local BigInt mixed with a zero-evidence dynamic param throws TypeError (was: silently wrong bigint)', () => {
  const f = jz('export let f = (v, w) => { let x = BigInt(v); return x - w }', { jzify: true }).exports.f
  let threw = null
  try { f(5, 2) } catch (e) { threw = e }
  ok(threw instanceof TypeError, 'JS: TypeError (Number 2 mixed with BigInt 5n)')
  // Negative control: two proven-local BigInts (no zero-evidence side at all)
  // stay on their existing, unaffected fast path — byte-identical structural
  // pin, verified by the "round-7: local BigInt() decls..." test suite above;
  // repeated here narrowly for this exact function shape.
  const both = jz('export let f = (v, w) => { let x = BigInt(v); let y = BigInt(w); return x - y }', { jzify: true }).exports.f
  is(both(5, 2), 3n)
  is(typeof both(5, 2), 'bigint')
})

// A BigInt-census value passed as a call-site ARGUMENT into a callee that
// applies unary `-`/`~` to its own parameter now correctly seeds that param's
// `presentVal`, so `emitNeg`/`~`'s own OR-arm (censusMaybeUndefinedKind,
// already asking unconditionally — §16's own "needed NO widening" finding)
// sees VAL.BIGINT instead of null.
//
// The local-receiver sibling below now has its own straight-line proof and
// fail-closed rejection for control-dependent BigInt writes. BigInt retirement Slice
// 1: same "collection" precondition (`m.set('a', 5n)`, a module-level Map) as every
// other test in this file.
test('single-call-site unary `-` param-hop: present-key BigInt census value (module-level Map) through a callee is JS-correct (regression pin, was KNOWN-FAIL) — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`
    const m = new Map(); m.set('a', 5n)
    const g = (v) => -v
    export let f = () => g(m.get('a'))
  `, { jzify: true })), /BigInt value at this collection/)
})
// Negative control — same precondition.
test('single-call-site unary `-` param-hop: absent Map key (module-level Map) through a callee is JS-correct — BigInt-into-Map strict-mode (opt-in) collection diagnostic', () => {
  if (onKernel()) return
  throws(() => withBigintStrict(() => jz(`
    const m = new Map(); m.set('a', 5n)
    const g = (v) => -v
    export let f = () => g(m.get('missing'))
  `, { jzify: true })), /BigInt value at this collection/)
})

// Plan-time has no caller localReps installed.
test('local Map present-key BigInt crosses a unary parameter hop', () => {
  for (const optimize of levels(false, 2, 3)) {
    const { f } = jz(`
      const g = (v) => -v
      export let f = () => { const m = new Map(); m.set('a', 5n); return g(m.get('a')) }
    `, { optimize }).exports
    is(f(), -5n, `O${optimize || 0}: local Map BigInt remains BigInt through unary -`)
  }
})

test('control-dependent local Map BigInt unary hop preserves both domains', () => {
  const src = `
    const g = (v) => -v
    export let f = (cond) => {
      const m = new Map()
      if (cond) m.set('a', 5n)
      return g(m.get('a'))
    }
  `
  for (const optimize of levels(false, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    is(f(true), -5n, `O${optimize || 0}: present BigInt stays BigInt`)
    ok(Number.isNaN(f(false)), `O${optimize || 0}: absent value negates to NaN`)
    is(f(1), -5n)
    ok(Number.isNaN(f(0)))
  }
})

test('written literal keys: a literal-key write outside a literal-bound layout declares the slot', () => {
  // A function property the plan flattens (the parser idiom `parse.comment[...]`),
  // a `let` global and a bundled module's initializer each write a key their
  // literal lacks.
  const v8 = (src) => Function(src.replace(/export (let|function|const)/g, '$1') + '; return main')()()
  const probe = `let r = '', cm, s; for (s in cm = parse.comment) r += s + ':' + cm[s].length + ','; return r + Object.keys(parse.comment).join('|') + '|' + ('#!' in parse.comment) + '|' + JSON.stringify(parse.comment) + '|' + Object.values(parse.comment).length`
  const ns = `export let parse = () => 1; parse.space = () => 2; parse.comment = { '//': '\\n', '/*': '*/' }; parse.comment['#!'] = '\\n'; export function main() { ${probe} }`
  const bundled = { code: `import { parse } from './parse.js'; import './shebang.js'; export function main() { ${probe} }`, modules: {
    './parse.js': `export let parse = () => 1; parse.space = () => 2; parse.comment = { '//': '\\n', '/*': '*/' }`,
    './shebang.js': `import { parse } from './parse.js'; parse.comment['#!'] = '\\n'`,
  } }
  const bracket = `let o = { a: 1 }; o['zz'] = 2; export function main() { let r = ''; for (const k in o) r += k; return r + '|' + Object.keys(o).length + '|' + ('zz' in o) + '|' + o.zz }`
  // A store to a key the literal already declares must not take a boxed
  // namespace layout (materializeAutoBoxSchemas): it once overwrote the slot beside it.
  const declared = `export let parse = () => 1; parse.space = () => 2; parse.comment = { '//': '\\n', hb: 'x' }; parse.comment.hb = 'y'; export function main() { return JSON.stringify(parse.comment) + '|' + parse.comment.hb + '|' + parse.comment['//'] }`
  for (const optimize of levels(0, 2, 3)) {
    is(jz(ns, { optimize }).exports.main(), v8(ns), `O${optimize}: flattened property`)
    is(jz(bundled.code, { optimize, modules: bundled.modules }).exports.main(), v8(ns), `O${optimize}: bundled initializer`)
    is(jz(bracket, { optimize }).exports.main(), v8(bracket), `O${optimize}: bracket key on a let global`)
    is(jz(declared, { optimize }).exports.main(), v8(declared), `O${optimize}: declared key store`)
  }
  // Dot and bracket forms of the same write behave alike, and a key written on
  // one path only is NOT present until that path runs: `in`, hasOwnProperty,
  // for-in and Object.keys all read what JS reads.
  const conditionalWrite = (write) => `let o = { a: 1 }; export function main(x) { if (x) ${write}; let r = ''; for (const k in o) r += k; return r + '|' + ('b' in o) + '|' + o.hasOwnProperty('b') + '|' + Object.keys(o).length }`
  for (const write of ["o['b'] = 2", 'o.b = 2']) {
    const src = conditionalWrite(write), built = levels(0, 2).map(optimize => [optimize, jzWat(src, { optimize })])
    for (const x of [0, 1]) {
      const expected = Function(src.replace(/export (let|function|const)/g, '$1') + '; return main')()(x)
      for (const [optimize, m] of built) is(m.fresh().exports.main(x), expected, `${write} x=${x} at O${optimize}`)
    }
  }
  // A top-level `??=` initializes a flattened property like a declaration: it
  // keeps a value already there, and a conditional top-level write is no
  // initializer: the property reads undefined until it runs.
  const kept = `export let parse = () => 1; parse.space = () => 2; parse.comment = { a: 1 }; parse.comment ??= { a: 2 }; export function main() { return parse.comment.a }`
  const conditional = `export let parse = () => 1; parse.space = () => 2; let on = 0; if (on) parse.comment = { a: 1 }; export function main() { return parse.comment === undefined ? 'unset' : parse.comment.a }`
  for (const optimize of levels(0, 2, 3)) {
    is(jz(kept, { optimize }).exports.main(), 1, `O${optimize}: ??= keeps the value already there`)
    is(jz(conditional, { optimize }).exports.main(), 'unset', `O${optimize}: a conditional top-level write is no initializer`)
  }
  if (onKernel()) return
  // The `??=` initialized property's reads in functions are slot reads, not
  // nullable dynamic gets, at every level.
  const lazy = `export let parse = () => 1; parse.space = () => 2; parse.comment ??= { a: 1 }; export function main() { return parse.comment.a }`
  ok(!funcWat(compile(lazy, { wat: true, optimize: 0 }), 'main').includes('$__dyn_get'), 'a ??= initialized property reads as a slot')
  if (belowOpt(1)) return   // the unroll is an optimization pass
  // The unroll and the slot reads are the codegen: no key list, no dynamic get.
  const loop = `export let parse = () => 1; parse.space = () => 2; parse.comment = { '//': '\\n', '/*': '*/' }; parse.comment['#!'] = '\\n'; export function main() { let n = 0, cm, s; for (s in cm = parse.comment) if (cm[s] === '\\n') n++; return n }`
  const body = funcWat(compile(loop, { wat: true }), 'main')
  ok(!body.includes('__keys_ro') && !body.includes('$__dyn_get'), 'for-in over the alias unrolls to slot reads')
  // The declared key's `undefined` is no value the slot holds when the next
  // statements store it (definite initialization through a bracket store):
  // `cm[s].length` is a string length, never the generic length dispatch.
  const len = funcWat(compile(loop.replace("if (cm[s] === '\\n') n++", 'n += cm[s].length'), { wat: true }), 'main')
  ok(len.includes('$__str_length') && !len.includes('$__length') && !len.includes('$__dyn_get'), 'a definitely stored key reads as a string')
})

// Declared keys across calls that cannot reach the literal
// A literal-key store after registration calls (a bundled parser's
// `parse.comment ??= {…}` … `binary('+', 10)` … `parse.comment['#!'] = …`) is
// still definite when every call between is a direct call to a module function
// whose body, defaults and direct callees never mention the literal's name and
// never run what the pass cannot name; builtin methods count as harmless when
// no method of the program bears the name and no argument can be a function.
const modulesOf = (main, extra = {}) => ({ './parse.js': `export const lookup = [], prec = {}\nexport const parse = (s) => s\nconst register = (d, c = d.op.charCodeAt(0), fn = lookup[c]) => lookup[c] = fn?.ops ? dispatch([d, ...fn.ops], fn.tail) : dispatch([d], fn)\nconst dispatch = (ops, tail, fn = (a, p) => { for (let i = 0; i < ops.length; i++) { const r = ops[i].map(a); if (r) return r } return tail?.(a, p) }) => (fn.ops = ops, fn.tail = tail, fn)\nexport const token = (op, p = 32, map) => register({ op, l: op.length, p: prec[op] = p, map, word: op.toUpperCase() !== op })\nexport const binary = (op, p) => token(op, p, (a, b) => a && [op, a, b])\nparse.comment ??= { '//': '\\n', '/*': '*/' }`, ...extra })
test('declared keys: registration calls between the literal and its store keep the layout closed', () => {
  const mods = { './ops.js': `import { binary } from './parse.js'\nbinary('+', 10)\nbinary('*', 11)`, './shebang.js': `import { parse } from './parse.js'\nparse.comment['#!'] = '\\n'` }
  const main = `import { parse } from './parse.js'\nimport './ops.js'\nimport './shebang.js'\nexport let keys = () => { let out = ''; for (const k in parse.comment) out += k + ';'; return out }\nexport let has = () => '#!' in parse.comment`
  const w = compile(main, { modules: modulesOf(main, mods), wat: true })
  ok(!/oednG|owloop/.test(w), 'no runtime enumeration: the layout closed')
  const { keys, has } = jz(main, { modules: modulesOf(main, mods) }).exports
  is(keys(), '//;/*;#!;'); is(has(), true)
})
// The dispatcher files its operators in a table through a callback a builtin
// calls in place (`by.forEach(l => l.push(...ops))`): the census reads the
// callback's parameter through the callback's own scope, which the summary
// still knows after flattenFuncNamespaces rewrote the bodies around it.
test('declared keys: a registration that fills a table through a callback keeps the layout closed', () => {
  const table = `const lookup = []\nconst dispatch = (ops) => { const by = []; for (const d of ops) (by[d.op.charCodeAt(0)] ||= []).push(d); by.forEach(l => l.push(...ops)); return (a) => by.length + a }\nconst token = (op) => { lookup[op.charCodeAt(0)] = dispatch([{ op }]) }\n`
  for (const [name, src, want] of [
    ['a let global', `let cfg = { a: 1 }\n${table}token('+')\ntoken('-')\ncfg.b = 2\nexport let keys = () => { let out = ''; for (const k in cfg) out += k + ';'; return out }\nexport let has = () => 'b' in cfg`, 'a;b;|true'],
    ['a function property', `const parse = (s) => s\nparse.comment ??= { '//': '\\n', '/*': '*/' }\n${table}token('+')\ntoken('-')\nparse.comment['#!'] = '\\n'\nexport let keys = () => { let out = ''; for (const k in parse.comment) out += k + ';'; return out }\nexport let has = () => '#!' in parse.comment`, '//;/*;#!;|true'],
  ]) {
    for (const optimize of levels(0, 2, 3)) { const { keys, has } = jz(src, { optimize }).exports; is(keys() + '|' + has(), want, `${name} O${optimize}`) }
    if (onKernel() || belowOpt(1)) continue
    ok(!/call \$__(prop_order|keys_ro|keys_dyn)\b/.test(funcWat(compile(src, { wat: true }), 'keys')), `${name}: no runtime enumeration, the layout closed`)
  }
})
test('declared keys stand down for a call that reaches the literal, an alias, a callback, a default', () => {
  const probeMod = { './probe.js': `import { parse } from './parse.js'\nexport const seen = []\nexport const look = () => seen.push('#!' in parse.comment)\nexport const noop = () => 0\nexport const withDefault = (o = parse.comment) => seen.push('#!' in o)\nexport const each = (arr, fn) => arr.forEach(fn)\nexport const viaLook = () => look()\nexport const hooks = [look]\nexport const fire = () => hooks[0]()\nexport const left = n => n > 0 ? right(n - 1) : look()\nexport const right = n => n > 0 ? left(n - 1) : noop()` }
  for (const [name, between] of [
    ['reaching call', `look()`],
    ['call through a callee that reaches', `viaLook()`],
    ['recursive call graph reaches the literal', `left(4)`],
    ['opposite entry of the recursive call graph', `right(5)`],
    ['call of a callee the census cannot see', `fire()`],
    ['alias', `const cm = parse.comment; noop(); seen.push('#!' in cm)`],
    ['callback argument', `each([1], () => seen.push('#!' in parse.comment))`],
    ['a callback\'s parameter\'s method', `;[{ run: () => look() }].forEach(o => o.run())`],
    ['a callback\'s parameter called', `;[() => look()].forEach(g => g())`],
    ['a callback\'s parameter\'s element called', `;[[() => look()]].forEach(l => l[0]())`],
    ['parameter default', `withDefault()`],
  ]) {
    const main = `import { parse } from './parse.js'\nimport { seen, look, noop, withDefault, each, viaLook, fire, left, right } from './probe.js'\n${between}\nparse.comment['#!'] = '\\n'\nexport let f = () => seen.join(',') + '|' + ('#!' in parse.comment)`
    is(jz(main, { modules: modulesOf(main, probeMod) }).exports.f(), 'false|true', name)
  }
})

// ── for-in over an open layout: the declared keys unrolled, the added keys after ──
test('for-in over an open layout lists the literal keys then the keys added later, break and continue included', () => {
  const src = `let cm = { a: 1, b: 2 }
export let add = (k, v) => { cm[k] = v }
export let all = () => { let out = ''; for (const k in cm) out += k + '=' + cm[k] + ';'; return out }
export let first = () => { let out = ''; for (const k in cm) { if (k === 'c') break; out += k + ';' } return out }
export let skip = () => { let out = ''; for (const k in cm) { if (k === 'b' || k === 'c') continue; out += k + ';' } return out }
export let last = () => { let s; for (s in cm) {} return s }`
  const want = oracle(src), got = jz(src).exports
  // an added array-index key enumerates ahead of the literal's strings: a
  // computed store may add one, so this layout keeps the runtime order
  for (const step of [null, ['c', 3], ['d', 4], ['0', 5], ['x', 6]]) {
    if (step) { want.add(...step); got.add(...step) }
    for (const fn of ['all', 'first', 'skip', 'last']) is(got[fn](), want[fn](), `${fn} after ${step?.[0] ?? 'nothing'}`)
  }
})
test('for-in over a layout with literal-key stores unrolls, with an index key or a number key it keeps the runtime order', () => {
  const lit = `let o = { a: 1, b: 2 }
export let add = () => { o.z = 3 }
export let keys = () => { let out = ''; for (const k in o) out += k; return out }`
  const idx = `let o = { a: 1, b: 2 }
export let add = () => { o['0'] = 3 }
export let keys = () => { let out = ''; for (const k in o) out += k; return out }`
  const num = `let o = { a: 1, b: 2 }
export let add = (i) => { o[i] = 3 }
export let keys = () => { let out = ''; for (const k in o) out += k; return out }`
  // the ordered runtime loop reads the schema row; the unrolled copies and their tail never do
  const keysFn = (src) => funcWat(compile(src, { wat: true, optimize: { watr: false } }), 'keys')
  ok(!/__schema_tbl/.test(keysFn(lit)), 'literal string keys: the declared keys unroll, the tail lists the added')
  ok(/__schema_tbl/.test(keysFn(idx)) && /__schema_tbl/.test(keysFn(num)), 'an index or number key keeps the ordered runtime loop')
  for (const [src, arg] of [[lit, undefined], [idx, undefined], [num, 0], [num, 7]]) {
    const want = oracle(src), got = jz(src).exports
    is(got.keys(), want.keys()); want.add(arg); got.add(arg); is(got.keys(), want.keys(), `after add(${arg})`)
  }
})
test('for-in sites alternate without evicting each other and see a global insert', () => {
  const src = `let a = { x: 1 }, b = { y: 2 }
export let add = (which, k, v) => { (which ? a : b)[k] = v }
export let sum = (n) => { let out = ''; for (let i = 0; i < n; i++) { for (const k in a) out += k; out += '|'; for (const k in b) out += k; out += ';' } return out }`
  const want = oracle(src), got = jz(src).exports
  is(got.sum(2), want.sum(2))
  want.add(1, 'z', 3); got.add(1, 'z', 3)
  is(got.sum(2), want.sum(2))
  want.add(0, 'w', 4); got.add(0, 'w', 4)
  is(got.sum(3), want.sum(3))
})
test('for-in at init sees a key the receiver gains right after, sidecar and global table alike', () => {
  const src = `const o = { a: 1 }
let first = ''
for (const k in o) first += k
o['b'] = 2
let second = ''
for (const k in o) second += k
export let add = (k) => { o[k] = 3 }
export let keys = () => { let out = ''; for (const k in o) out += k; return out }
export let init = () => first + '|' + second`
  const want = oracle(src), got = jz(src).exports
  is(got.init(), want.init())
  is(got.keys(), want.keys())
  want.add('c'); got.add('c')
  is(got.keys(), want.keys())
})

test('for-in: two literals of one layout keep their own added keys', () => {
  // the added-key facts are per construction site: an index key added to the
  // second literal alone keeps that one on the runtime order, the first unrolled
  const src = `let a = { x: 1, y: 2 }, b = { x: 3, y: 4 }
export let add = () => { b['0'] = 5 }
export let ka = () => { let s = ''; for (const k in a) s += k; return s }
export let kb = () => { let s = ''; for (const k in b) s += k; return s }`
  const want = oracle(src), got = jz(src).exports
  for (const fn of ['ka', 'kb']) is(got[fn](), want[fn](), fn)
  want.add(); got.add()
  for (const fn of ['ka', 'kb']) is(got[fn](), want[fn](), `${fn} after add`)
  const wat = compile(src, { wat: true, optimize: { watr: false } })
  ok(!/__schema_tbl/.test(funcWat(wat, 'ka')) && /__schema_tbl/.test(funcWat(wat, 'kb')), 'the untouched literal unrolls, the indexed one keeps the ordered loop')
})

// A typed store takes its value's number (ToNumber: an object's valueOf) for
// every element kind, before the index decides whether anything is stored.
test('typed stores take the number of an object value for every element kind, in range or not', () => {
  for (const ctor of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array', 'Float64Array']) {
    const src = `export function f(i) {
      let events = 0; const a = new ${ctor}(2)
      function rhs() { events = events * 10 + 2; return { valueOf() { events = events * 10 + 3; return 7.6 } } }
      const r = (a[(events = events * 10 + 1, i)] = rhs())
      return [events, a[0], a[1], typeof r]
    }`
    const expected = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const i of [0, 1, 5, -1]) is(f(i), expected(i), `O${optimize}: ${ctor}[${i}]`)
    }
  }
})

test('a module binding given an empty literal inside a function reads its keys from every function', () => {
  // `cache = {}` in one function, keys stored in another and read by name in a third:
  // the allocation takes the binding's published kind, which every reader shares.
  const src = `let cache = null
    export function f(n) { if (!cache) cache = {}; const t = [n, n]; return t.length }
    export function g(n) { const z = [7, 8, 9, n]; cache['k' + (n & 1)] = n; cache.last = n; return z.length }
    export let read = () => 'k:' + cache.k0 + cache['k1'] + ':' + cache.last`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const m = jz(src, { optimize }).exports, js = oracle(src)
    for (const x of [m, js]) { x.f(1); x.g(5); x.f(2); x.g(6) }
    is(m.read(), js.read(), `O${optimize}`)
  }
})

// A store under a computed key through a receiver the summary lost the shape of
// (a function the host can take, so its parameter is any object) reaches every
// lost layout's fields; a read of such a field joins what those stores put
// (summary/index.js wildStore). The record is read by reference: the facts are
// published before the solve runs, and a copy of its first values made the
// read of `o.y` a Number while a string went there.
const WILD = {
  inPlace: `const o = { x: 1 }
const put = (r, k, v) => { r[k] = v }
export let getPut = () => put
export let run = (s, v) => { put(o, s, v); return o.y + 1 }`,
  helper: `const o = { x: 1 }
const put = (r, k, v) => { r[k] = v }
const get = (r) => r.y
export let getPut = () => put
export let run = (s, v) => { put(o, s, v); return get(o) + 1 }`,
}

test('dyn keys: a field a computed-key store reaches through a lost shape reads every value stored', () => {
  for (const [name, src] of Object.entries(WILD)) for (const optimize of [false, true, 'size', 'speed']) {
    const host = oracle(src), m = jz(src, { optimize }).exports
    for (const [s, v] of [['y', 'a'], ['y', 5], ['x', 'b'], ['y', 2.5]]) is(m.run(s, v), host.run(s, v), `${name} run(${s}, ${v}) at ${optimize}`)
  }
})

// `delete o.k` removes a member by its name as `delete o[k]` does one by its value: a layout keeps
// the slot and marks it (layout.js), a dictionary and a sidecar lose the entry.
test('delete: a member named where it is deleted', () => {
  const src = `const held = { x: 1, y: 2 }
    class C { constructor() { this.x = 1; this.y = 2 } m() { return this.x } drop() { return delete this.x } }
    const cfg = (o) => { if (o.legacy) { o.mode = 'old'; delete o.legacy } return JSON.stringify(o) }
    export const literal = () => { const o = { a: 1, b: 2 }; const r = delete o.a; return [r, Object.keys(o).join(), o.a, 'a' in o].join() }
    export const again = () => { const o = { a: 1, b: 2 }; delete o['a']; o.a = 5; return [Object.keys(o).length, o.a, 'a' in o].join() }
    export const field = () => { const o = new C(), r = o.drop(); return [r, Object.keys(o).join(), o.m(), 'x' in o].join() }
    export const module = () => { delete held.x; return [held.x === undefined, 'x' in held, held.y].join() }
    export const added = () => { const o = {}; o.k = 3; o.j = 4; delete o.k; let s = ''; for (const k in o) s += k; return s }
    export const nested = () => { const q = { s: null }; q.s = { t: 1, u: 2 }; delete q.s.t; const s = JSON.stringify(q); delete q?.s; return s + JSON.stringify(q) }
    export const arms = () => cfg({ legacy: true, n: 1 }) + cfg({ legacy: false, n: 1 })
    export const own = () => { const f = () => 1; f.q = 2; delete f.q; const xs = [1, 2, 3]; delete xs.foo; return [f.q === undefined, xs.length].join() }`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} at ${optimize}`)
  }
})
// The binding of a `for…of` or a `for…in` declared by `const` or by `let` is one thing to the compiler: no reader of the
// lowered loop may ask for the word.
test('for-of and for-in: a loop\'s const compiles to the code of its let', () => {
  for (const [name, src] of [
    ['a string\'s characters', `(n) => { let r = 0, s = 'ba' + 'nana'; for (K c of s) r += c.charCodeAt(0) * n; return r }`],
    ['an array', `(n) => { const xs = [1, 2, n]; let s = 0; for (K x of xs) s += x; return s }`],
    ['a map\'s pairs', `(n) => { const m = new Map([[1, n], [2, 3]]); let s = 0; for (K [k, v] of m) s += k * v; return s }`],
    ['records', `(n) => { const m = [{ x: 1, y: n }, { x: 2, y: 3 }]; let s = 0; for (K { x, y } of m) s += x * y; return s }`],
    ['an object\'s keys', `(n) => { const o = { a: 1, b: n }; let s = 0; for (K k in o) s += o[k]; return s }`],
    ['closures', `(n) => { const fs = []; for (K x of [1, 2, n]) fs.push(() => x); let s = 0; for (K f of fs) s += f(); return s }`],
  ]) {
    const of = (word) => `export let f = ${src.replaceAll('(K ', `(${word} `)}`
    is(compile(of('const'), { wat: true }), compile(of('let'), { wat: true }), name)
    is(jz(of('const')).exports.f(5), oracle(of('const')).f(5), name)
  }
})
