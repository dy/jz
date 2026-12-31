import test from 'tst'
import { is, throws } from 'tst/assert.js'
import { parseRegex, compileRegex } from '../module/regex.js'
import { evaluate, cases, oracle, jz, compile } from './util.js'
import { adaptI64, onKernel, levels } from './_matrix.js'
import { instantiate } from '../interop.js'

/** Compile + run an expression, its value read back (for string-returning expressions) */
function evalStr(code) {
  return instantiate(compile(`export let main = () => ${code}`)).exports.main()
}

test('regex: each instance owns its properties and matching cursor', () => {
  const src=`export function f(key,n){
    const a=/x/g,b=new RegExp('x','g'),alias=a;
    a.extra=n;b[key]=n+1;alias[key]=n+2;
    const first=a.test('xx'),second=b.exec('xx');
    return [a===b,alias===a,typeof a,a instanceof RegExp,a instanceof Object,
      a.extra,a[key],b[key],first,second[0],a.lastIndex,b.lastIndex,
      a.test('xx'),a.lastIndex,b.lastIndex,Object.keys(a),Object.getOwnPropertyNames(a),
      JSON.stringify({a,b})]}
    export function make(n){const r=/x/gi;r.extra=n;r.lastIndex=n;return r}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports
    for(const [key,n] of [['extra',1],['extra',1],['other',7],['other',0],['extra',2]])
      is(got.f(key,n),ref.f(key,n),`properties/cursors ${key} ${n} O${optimize}`)
    for(const n of [0,0,3,1]){
      const r=got.make(n),want=ref.make(n)
      is([r instanceof RegExp,r.source,r.flags,r.lastIndex,r.extra,Object.keys(r)],
        [true,want.source,want.flags,want.lastIndex,want.extra,Object.keys(want)],`host RegExp ${n} O${optimize}`)
    }
  }
})

test('regex: aliases and same-site allocations retain separate instance identity', () => {
  const src=`function make(){return /x/g}
    export function f(){const a=/x/g,alias=a,b=/x/g,other=b;
      alias.lastIndex=1;other.lastIndex=0;const first=alias.exec('xx'),second=other.exec('xx');
      const x=make(),y=make();x.extra=3;y.extra=7;
      return [first.index,second.index,a.lastIndex,b.lastIndex,alias.source,alias.flags,
        a===alias,a===b,x===y,x.extra,y.extra]}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports
    for(let i=0;i<3;i++)is(got.f(),ref.f(),`aliases/repeated constructors O${optimize}`)
  }
})

test('regex: lastIndex conversion preserves argument order, effects and errors', () => {
  const src=`export function f(mode){let trace='',a=/x/g;const old=a,b=/x/g;
    a.lastIndex={valueOf(){trace+='l';if(mode===2)throw 9;return mode===3?-3:1}};
    const input={toString(){trace+='s';if(mode===1)throw 7;a=b;return 'xx'}};
    try{const match=a.exec(input);return [trace,match[0],match.index,old.lastIndex,b.lastIndex]}
    catch(e){return [trace,e,old.lastIndex===old.lastIndex,b.lastIndex]}}
    export function nonGlobal(){let n=0;const r=/x/;r.lastIndex={valueOf(){n++;return 9}};
      return [r.test('x'),n]}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports
    for(const mode of [0,0,1,2,3,0])is(got.f(mode),ref.f(mode),`coercion/throw ${mode} O${optimize}`)
    is(got.nonGlobal(),ref.nonGlobal(),`nonglobal ToLength O${optimize}`)
  }
})

test('regex: computed deletion rejects lastIndex after key coercion', () => {
  const src=`export function f(name){"use strict";const r=/x/;r.extra=7;let trace='';
    const key={toString(){trace+='k';return name}};
    try{return [delete r[key],trace,r.lastIndex,r.extra]}
    catch(e){return [e instanceof TypeError,trace,r.lastIndex,r.extra]}}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports
    for(const key of ['extra','missing','lastIndex','extra'])is(got.f(key),ref.f(key),`delete ${key} O${optimize}`)
  }
})

test('regex: native getters and conversions preserve receiver effects', () => {
  const src=`export function f(key,mode){"use strict";const r=/x/ig;let trace='';
    const k={toString(){trace+='k';if(mode===1)throw 8;return key}};
    function value(){trace+='v';if(mode===2)throw 9;return 7}
    let threw=false;try{r[k]=value()}catch(e){threw=e instanceof TypeError||e===8||e===9}
    return [threw,trace,r[key],r.source,r.flags,r.lastIndex,String(r),r.toString(),Object.prototype.toString.call(r),Object.hasOwn(r,key)]}
    export function custom(mode){const r=/x/;r.toString=()=>mode?'own':7;return [String(r),r+'',r.toString()]}
    export function number(mode){const r=/x/;r.valueOf=()=>mode?7:0;return [Number(r),r*2]}
    export function tag(mode){const v=mode?/x/:{};return Object.prototype.toString.call(v)}
    export function absent(n){let r=/x/;if(n)r=null;try{return [r.source,r.lastIndex]}catch(e){return e instanceof TypeError}}
    export function unicode(key){const r=/a/gu;return [r.flags,r[key],String(/a/u),r.toString(),r]}
    export function meta(mode){let calls=0;function make(){calls++;return mode?/a/g:/b/i}return [make().source,make().flags,make().global,calls]}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports
    for(const key of ['source','flags','global','lastIndex','extra',1,-0,2.5])for(const mode of [0,1,2])is(got.f(key,mode),ref.f(key,mode),`${key}/${mode} O${optimize}`)
    const u=got.unicode('flags'),v=ref.unicode('flags');is(u.slice(0,4),v.slice(0,4),`unicode getters O${optimize}`);is([u[4].source,u[4].flags,u[4] instanceof RegExp],['a','gu',true],`unicode host O${optimize}`)
    for(const mode of [0,1]){is(got.custom(mode),ref.custom(mode),`override O${optimize}`);is(got.number(mode),ref.number(mode),`number hint O${optimize}`);is(got.tag(mode),ref.tag(mode),`brand O${optimize}`);is(got.meta(mode),ref.meta(mode),`dynamic metadata O${optimize}`);is(got.absent(mode),ref.absent(mode),`nullable receiver O${optimize}`)}
  }
})

test('regex: schemas and pattern metadata reset between compilations', () => {
  const first=`export function f(){return [/x/g,{lastIndex:3},{get value(){return 4}}]}
    export function names(){const r=/x/g;const o={get value(){return 4}};return [Object.getOwnPropertyNames(r),Object.getOwnPropertyNames(o)]}`
  const other=`export function f(){return [new RegExp(${JSON.stringify('\ud800')}),/a\\/b/i]}`
  for(const optimize of levels(0,1,2,3,'size'))for(const src of [first,first,other,first]){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    const a=got.f(),b=want.f()
    is(a.map(v=>v instanceof RegExp),b.map(v=>v instanceof RegExp),`native identity O${optimize}`)
    is(a.map(v=>v instanceof RegExp?[v.source,v.flags,v.lastIndex]:v),b.map(v=>v instanceof RegExp?[v.source,v.flags,v.lastIndex]:v),`metadata O${optimize}`)
    if(got.names)is(got.names(),want.names(),`own accessor names O${optimize}`)
  }
})

test('regex: module cursors and empty matches retain their own state across calls', () => {
  const src=`const a=/x/g,b=/(?:)/g;export function f(text,reset){if(reset){a.lastIndex=0;b.lastIndex=0}
    const x=a.exec(text),y=b.exec(text);return [x?x.index:-1,y?y.index:-1,a.lastIndex,b.lastIndex]}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const args of [['xx',1],['xx',0],['',0],['x',0],['xx',1],['xx',0]])is(got.f(...args),want.f(...args),`retained cursors O${optimize}`)
  }
})

test('regex: host results are snapshots and reset retains numeric cursor state', () => {
  const src=`const r=/x/g;export function next(){return [r.test('xxx'),r.lastIndex]}
    export function read(){return r}`
  for(const optimize of levels(0,1,2,3,'size')){
    const mod=jz(src,{optimize}),got=mod.exports
    is(got.next(),[true,1],`first cursor O${optimize}`)
    const first=got.read();first.lastIndex=99;first.extra=7
    const second=got.read()
    is([first===second,second.lastIndex,second.extra],[false,1,undefined],`host snapshot O${optimize}`)
    mod.memory.reset()
    is(got.next(),[true,2],`numeric state survives reset O${optimize}`)
    is(got.next(),[true,3],`reuse after reset O${optimize}`)
  }
})

test('regex: cursor conversion handles Number boundaries and rejects implicit BigInt', () => {
  const src=`export function f(n){const r=/x/g;r.lastIndex=n;const before=r.lastIndex;const m=r.exec('xx');return [before,m?m.index:-1,r.lastIndex]}
    export function big(){const r=/x/g;r.lastIndex=1n;try{r.exec('x');return false}catch(e){return e instanceof TypeError}}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports
    for(const n of [0,-0,-3,0.5,1.9,2,2147483648,Infinity,-Infinity,NaN])is(got.f(n),ref.f(n),`cursor ${n} O${optimize}`)
    is(got.big(),true,`implicit BigInt O${optimize}`)
  }
})

test('regex: an own toJSON hook uses the ordinary property protocol', () => {
  const src=`export function f(mode){const r=/x/;const o={};let trace='';
    function hook(key){trace+=key||'root';if(mode===1)throw 9;return mode===2?undefined:3}
    r.toJSON=hook;o.toJSON=hook;
    try{return [JSON.stringify(r),JSON.stringify(o),JSON.stringify({r,o}),trace]}
    catch(e){return [e,trace]}}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size'))for(const mode of [0,1,2])is(jz(src,{optimize}).exports.f(mode),ref.f(mode),`own JSON hook ${mode} O${optimize}`)
})

test('regex: brand checks cannot read raw BigInt payloads as object pointers', () => {
  const src=`export function f(mode){const r=/x/,n=0x7ffb000000000001n;
    const v=mode===0?n:mode===1?r:mode===2?null:7;
    return [n instanceof RegExp,n instanceof Object,v instanceof RegExp,v instanceof Object]}`
  const ref=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports
    for(const mode of [0,1,2,3,0])is(got.f(mode),ref.f(mode),`brand domain ${mode} O${optimize}`)
  }
})

// Parser tests

test('regex: literal chars', () => {
  is(parseRegex('a'), ['seq', 'a'])
  is(parseRegex('abc'), ['seq', 'a', 'b', 'c'])
})

test('regex: alternation', () => {
  is(parseRegex('a|b'), ['|', 'a', 'b'])
  is(parseRegex('a|b|c'), ['|', 'a', 'b', 'c'])
  is(parseRegex('ab|cd'), ['|', ['seq', 'a', 'b'], ['seq', 'c', 'd']])
})

test('regex: quantifiers', () => {
  is(parseRegex('a*'), ['*', 'a'])
  is(parseRegex('a+'), ['+', 'a'])
  is(parseRegex('a?'), ['?', 'a'])
  is(parseRegex('a*?'), ['*?', 'a'])
  is(parseRegex('a+?'), ['+?', 'a'])
  is(parseRegex('ab*'), ['seq', 'a', ['*', 'b']])
  is(parseRegex('a+b'), ['seq', ['+', 'a'], 'b'])
})

test('regex: repetition {n,m}', () => {
  is(parseRegex('a{3}'), ['{}', 'a', 3, 3])
  is(parseRegex('a{2,5}'), ['{}', 'a', 2, 5])
  is(parseRegex('a{2,}'), ['{}', 'a', 2, Infinity])
  is(parseRegex('a{2,}?'), ['{}?', 'a', 2, Infinity])
})

test('regex: left brace literals', () => {
  is(parseRegex('a{'), ['seq', 'a', '{'])
  is(parseRegex('a{b'), ['seq', 'a', '{', 'b'])
})

test('regex: character classes', () => {
  is(parseRegex('[abc]'), ['[]', 'a', 'b', 'c'])
  is(parseRegex('[a-z]'), ['[]', ['-', 'a', 'z']])
  is(parseRegex('[a-zA-Z]'), ['[]', ['-', 'a', 'z'], ['-', 'A', 'Z']])
  is(parseRegex('[^abc]'), ['[^]', 'a', 'b', 'c'])
  is(parseRegex('[a-]'), ['[]', 'a', '-'])
})

test('regex: escapes', () => {
  is(parseRegex('\\d'), ['\\d'])
  is(parseRegex('\\w'), ['\\w'])
  is(parseRegex('\\s'), ['\\s'])
  is(parseRegex('\\D'), ['\\D'])
  is(parseRegex('\\n'), ['seq', '\n'])
  is(parseRegex('\\t'), ['seq', '\t'])
  is(parseRegex('\\.'), ['seq', '.'])
  is(parseRegex('\\\\'), ['seq', '\\'])
})

test('regex: escapes in class', () => {
  is(parseRegex('[\\d]'), ['[]', ['\\d']])
  is(parseRegex('[\\n]'), ['[]', '\n'])
  is(parseRegex('[\\]]'), ['[]', ']'])
})

test('regex: anchors', () => {
  is(parseRegex('^a'), ['seq', ['^'], 'a'])
  is(parseRegex('a$'), ['seq', 'a', ['$']])
  is(parseRegex('^a$'), ['seq', ['^'], 'a', ['$']])
})

test('regex: dot', () => {
  is(parseRegex('.'), ['.'])
  is(parseRegex('a.b'), ['seq', 'a', ['.'], 'b'])
  is(parseRegex('.*'), ['*', ['.']])
})

test('regex: groups', () => {
  is(parseRegex('(a)'), ['()', 'a', 1])
  is(parseRegex('(ab)'), ['()', ['seq', 'a', 'b'], 1])
  is(parseRegex('(?:a)'), ['(?:)', 'a'])
  is(parseRegex('(a|b)'), ['()', ['|', 'a', 'b'], 1])
  is(parseRegex('(a)+'), ['+', ['()', 'a', 1]])
})

test('regex: named capture groups', () => {
  const ast = parseRegex('(?<word>\\w+)')
  // The capture name rides the group node itself (4th element) — the AST structure
  // survives the parse→compile handoff under self-compile, whereas module-level parse
  // state (the groupNames array) does not. ast.groupNames stays populated too.
  is(ast, ['()', ['+', ['\\w']], 1, 'word'])
  is(ast.groups, 1)
  is(ast.groupNames[1], 'word')
})

test('regex: nested groups', () => {
  is(parseRegex('((a))'), ['()', ['()', 'a', 2], 1])
  is(parseRegex('(a(b)c)'), ['()', ['seq', 'a', ['()', 'b', 2], 'c'], 1])
})

test('regex: lookahead', () => {
  is(parseRegex('a(?=b)'), ['seq', 'a', ['(?=)', 'b']])
  is(parseRegex('a(?!b)'), ['seq', 'a', ['(?!)', 'b']])
})

test('regex: lookbehind', () => {
  is(parseRegex('(?<=a)b'), ['seq', ['(?<=)', 'a'], 'b'])
  is(parseRegex('(?<!a)b'), ['seq', ['(?<!)', 'a'], 'b'])
})

test('regex: backreference', () => {
  is(parseRegex('(a)\\1'), ['seq', ['()', 'a', 1], ['\\1']])
  is(parseRegex('(.)\\1'), ['seq', ['()', ['.'], 1], ['\\1']])
})

test('regex: complex patterns', () => {
  const email = parseRegex('\\w+@\\w+\\.\\w+')
  is(email[0], 'seq')
  is(email[1], ['+', ['\\w']])

  const num = parseRegex('-?\\d+\\.?\\d*')
  is(num[0], 'seq')

  const hex = parseRegex('#[0-9a-fA-F]{6}')
  is(hex[0], 'seq')
  is(hex[1], '#')
  is(hex[2][0], '{}')
  is(hex[2][2], 6)
})

test('regex: flags stored', () => {
  const ast = parseRegex('abc', 'gi')
  is(ast.flags, 'gi')
})

test('regex: group count', () => {
  const ast = parseRegex('(a)(b)(c)')
  is(ast.groups, 3)

  const ast2 = parseRegex('(?:a)(b)')
  is(ast2.groups, 1)
})

test('regex: errors', () => {
  throws(() => parseRegex('[abc'), /Unclosed/)
  throws(() => parseRegex('(abc'), /Unclosed/)
  throws(() => parseRegex('(?abc)'), /Invalid group/)
})

test('regex: empty pattern', () => {
  is(parseRegex(''), ['seq'])
})

test('regex: word boundary', () => {
  is(parseRegex('\\b'), ['\\b'])
  is(parseRegex('\\bword\\b'), ['seq', ['\\b'], 'w', 'o', 'r', 'd', ['\\b']])
})

test('regex: hex/unicode escapes', () => {
  is(parseRegex('\\x41'), ['seq', 'A'])
  is(parseRegex('\\u0041'), ['seq', 'A'])
  is(parseRegex('[\\x41-\\x5A]'), ['[]', ['-', 'A', 'Z']])
})

// Codegen tests

test('regex: terminal character runs need no retry loop', () => {
  for (const pattern of ['a+$', '[a-z]+$', '([a-z]+)$', '(?:[a-z]+|\\d+)$', '([^x]{1,4})$'])
    is(compileRegex(parseRegex(pattern)).includes('$gbt_'), false, pattern)
  is(compileRegex(parseRegex('a+ab')).includes('$gbt_'), true, 'retry retained')
})

test('regex: terminal character runs preserve captures, bounds and anchors', () => {
  const texts = ['', 'a', 'aaaa', 'baaaa', 'aaaab', 'aab', '12', '12345', 'ABC', 'ab\nx', 'ab\n', 'ab\r\n', 'xabc', '😀😀', '\ud800']
  for (const [pattern, flags] of [
    ['(a+)$', ''], ['([ab]*)$', ''], ['([a-z]{2,4})$', 'i'],
    ['(\\d+)$', ''], ['(.+)$', 'su'], ['([^x]+)$', 'u'],
    ['a+ab', ''], ['a+(?=a)', ''], ['(a+)$', 'm'],
  ]) {
    const native = new RegExp(pattern, flags)
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const { match } = jz(`export function match(s) {
        const m = /${pattern}/${flags}.exec(s)
        return m ? [m.index, m[0], m[1]] : null
      }`, { optimize }).exports
      for (const text of texts) {
        const m = native.exec(text)
        is(match(text), m ? [m.index, m[0], m[1]] : null, `/${pattern}/${flags} O${optimize} ${JSON.stringify(text)}`)
      }
    }
  }
})

test('regex: compile literal', () => {
  const ast = parseRegex('abc')
  const wat = compileRegex(ast)
  is(wat.includes('func $regex_match'), true)
  is(wat.includes('i32.const 97'), true)
  is(wat.includes('i32.const 98'), true)
  is(wat.includes('i32.const 99'), true)
})

test('regex: compile char class', () => {
  const ast = parseRegex('[a-z]')
  const wat = compileRegex(ast)
  is(wat.includes('i32.ge_u'), true)
  is(wat.includes('i32.le_u'), true)
})

test('regex: compile quantifier', () => {
  const ast = parseRegex('a+')
  const wat = compileRegex(ast)
  is(wat.includes('loop'), true)
})

test('regex: compile alternation', () => {
  const ast = parseRegex('a|b')
  const wat = compileRegex(ast)
  is(wat.includes('block $alt'), true)
})

test('regex: compile capture group', () => {
  const ast = parseRegex('(a)')
  const wat = compileRegex(ast)
  is(wat.includes('$g1_start'), true)
  is(wat.includes('$g1_end'), true)
})

test('regex: compile \\d', () => {
  const ast = parseRegex('\\d+')
  const wat = compileRegex(ast)
  is(wat.includes('i32.const 48'), true)
  is(wat.includes('i32.const 57'), true)
})

test('regex: compile word boundary', () => {
  const ast = parseRegex('\\bword\\b')
  const wat = compileRegex(ast)
  is(wat.includes('i32.xor'), true)
})

test('regex: compile backreference', () => {
  const ast = parseRegex('(.)\\1')
  const wat = compileRegex(ast)
  is(wat.includes('$g1_start'), true)
  is(wat.includes('$g1_end'), true)
  is(wat.includes('$br_i'), true)
})

// Integration tests

test('regex: basic test()', async () => {
  is(await evaluate('/abc/.test("hello abc world")'), true)
  is(await evaluate('/abc/.test("hello xyz world")'), false)
})

test('regex: module-level variable test()', () => {
  const r = jz('const re = /abc/; export let f = (s) => re.test(s)')
  const m = r.memory
  is(r.exports.f(m.String('xabcx')), true)
  is(r.exports.f(m.String('xyz')), false)
})

test('regex: hoisted module vars retain literal identity and lastIndex', () => {
  for (const optimize of levels(0, 2, 3)) {
    const r = jz(`
      var re = /a/g, unicode = /./ug
      export function f() {
        re.lastIndex = 0
        const first = re.exec('aXa').index
        const second = re.exec('aXa').index
        const end = re.exec('aXa') === null
        unicode.lastIndex = 0
        unicode.exec('𝌆')
        return [first, second, end, re.lastIndex, unicode.lastIndex]
      }
    `, { jzify: true, optimize })
    for (let i = 0; i < 2; i++) is(r.memory.read(r.exports.f()), [0, 2, true, 0, 2])
  }
})

test('regex: RegExp constructor accepts const string expressions', () => {
  const r = jz(`
    const prefix = "ab"
    const flags = "i"
    const re = new RegExp("^" + prefix + "c$", flags)
    export let f = () => re.test("ABC") * 10 + re.test("xbc")
  `)
  is(r.exports.f(), 10)
})

test('regex: RegExp constructor folds template with const array join', () => {
  const r = jz(`
    export let f = () => {
      const codes = ["PB", "PC"]
      const re = new RegExp(\`^(\${codes.join("|")})$\`)
      return re.test("PB") * 10 + re.test("PX")
    }
  `)
  is(r.exports.f(), 10)
})

test('regex: RegExp constructor folds jzified var string assignment', () => {
  const r = jz(`
    var source = "cat|dog"
    export let f = () => new RegExp(source).test("dog")
  `, { jzify: true })
  is(r.exports.f(), true)
})

test('regex: RegExp constructor folds jzified hoisted var template parts', () => {
  const r = jz(`
    var left = "cat"
    var right = "dog"
    function matches(value) {
      return new RegExp(\`^(\${left}|\${right})$\`, "i").test(value)
    }
    export let f = () => matches("DOG") * 10 + matches("bird")
  `, { jzify: true })
  is(r.exports.f(), 10)
})

test('regex: anchors', async () => {
  is(await evaluate('/^hello/.test("hello world")'), true)
  is(await evaluate('/^world/.test("hello world")'), false)
  is(await evaluate('/world$/.test("hello world")'), true)
})

test('regex: quantifiers', async () => {
  is(await evaluate('/ab*c/.test("ac")'), true)
  is(await evaluate('/ab*c/.test("abc")'), true)
  is(await evaluate('/ab+c/.test("ac")'), false)
  is(await evaluate('/ab+c/.test("abc")'), true)
  is(await evaluate('/ab?c/.test("ac")'), true)
})

test('regex: left brace literal test()', async () => {
  is(await evaluate('/a{/.test("a{")'), true)
  is(await evaluate('/a{b/.test("a{b")'), true)
  is(await evaluate('/a{2}/.test("aa")'), true)
})

test('regex: character classes', async () => {
  is(await evaluate('/[abc]/.test("b")'), true)
  is(await evaluate('/[abc]/.test("d")'), false)
  is(await evaluate('/[a-z]/.test("m")'), true)
  is(await evaluate('/[^abc]/.test("d")'), true)
})

test('regex: alternation', async () => {
  is(await evaluate('/cat|dog/.test("I have a cat")'), true)
  is(await evaluate('/cat|dog/.test("I have a dog")'), true)
  is(await evaluate('/cat|dog/.test("I have a bird")'), false)
})

test('regex: escape sequences', async () => {
  is(await evaluate('/\\d/.test("abc123")'), true)
  is(await evaluate('/\\d/.test("abc")'), false)
  is(await evaluate('/\\w/.test("_test")'), true)
  is(await evaluate('/\\s/.test("hello world")'), true)
})

test('regex: stored in variable', () => {
  is(jz('export let f = () => { let r = /abc/; return r.test("xabcy") }').exports.f(), true)
  is(jz('export let f = () => { let r = /xyz/; return r.test("abc") }').exports.f(), false)
})

test('regex: str.search()', async () => {
  is(await evaluate('"hello world".search(/world/)'), 6)
  is(await evaluate('"hello world".search(/xyz/)'), -1)
  is(await evaluate('"abc123def".search(/\\d+/)'), 3)
  is(await evaluate('"test".search(/^test$/)'), 0)
})

test('regex: str.replace(regex, str)', () => {
  is(evalStr('"hello world".replace(/world/, "there")'), 'hello there')
  is(evalStr('"abc123".replace(/\\d+/, "NUM")'), 'abcNUM')
  is(evalStr('"foo bar".replace(/o/, "0")'), 'f0o bar')
})

test('regex: str.replace(str, str) fallback through __str_replace', () => {
  // search arg is a non-regex value → resolveRegex returns null and the
  // .string:replace emitter falls through to __str_replace, which takes
  // (i64, i64, i64). Args must be passed as i64 string handles, not f64.
  const wasm = compile(`
    let s = "hello world", q = "world", r = "there"
    export let a = () => s.replace(q, r)
    export let b = () => "abc123def".replace("123", "-")
  `)
  const { exports } = instantiate(wasm)
  is(exports.a(), 'hello there')
  is(exports.b(), 'abc-def')
})

test('regex: str.split(regex)', async () => {
  is(await evaluate('"a1b2c3".split(/\\d/).length'), 4)
  is(await evaluate('"one  two   three".split(/\\s+/).length'), 3)
  is(await evaluate('"a,b;c".split(/[,;]/).length'), 3)
})

test('regex: regex.exec()', async () => {
  is(evalStr('/abc/.exec("xabcy")[0]'), 'abc')
  // exec() returns null on no-match (matches JS; was 0 before exec() returned NULL_NAN)
  is(await evaluate('/xyz/.exec("abc")'), null)
})

test('regex: regex.exec() named capture groups', async () => {
  is(evalStr('/^(?<kind>\\w+)-(?<id>\\d+)$/.exec("item-42").groups.kind'), 'item')
  is(evalStr('/^(?<kind>\\w+)-(?<id>\\d+)$/.exec("item-42").groups.id'), '42')
  is(await evaluate('/(?<a>a).|(?<x>x)/.exec("ab").groups.x'), undefined)
})

test('regex: str.match(regex)', async () => {
  is(evalStr('"hello world".match(/world/)[0]'), 'world')
  is(await evaluate('"hello".match(/xyz/)'), null)
  is(evalStr('"a1b22".match(/\\d+/g).join()'), '1,22', 'with /g: every match')
  is(await evaluate('"abc".match(/\\d/g)'), null, 'with /g and no match: null')
})

test('regex: str.match(string) with no match is null', () => {
  // (the pattern a string: the search's own emitter, module/string.js, which answered the Number 0)
  const src = `const VS = ['ab', 'hello']
    const show = (r) => r === null ? 'null' : typeof r + ':' + r
    export let a = () => show('ab'.match('o'))
    export let b = (i) => show(VS[i].match('o'))
    export let c = (s) => show(s.match('lo'))
    export let d = (s) => { const r = s.match('o'); return r === null ? -1 : r.length }`
  const jsOf = oracle(src), wasm = jz(src).exports
  for (const [name, arg] of [['a'], ['b', 0], ['b', 1], ['c', 'ab'], ['c', 'hello'], ['d', 'ab'], ['d', 'hello']])
    is(wasm[name](arg), jsOf[name](arg), `${name}(${arg ?? ''})`)
})

test('regex: str.match(regex) named capture groups', () => {
  is(evalStr('"item:abc-123".match(/^item:(?<slug>[\\w-]+)$/).groups.slug'), 'abc-123')
})

// Stress tests — real-world patterns, edge cases, conformance
// (PCRE/Perl test vectors, validation patterns, backtracking edges)

test('regex stress: quantifiers / anchors / alternation / groups / classes', () => {
  cases([
    // Greedy vs lazy quantifiers
    ['greedy * matches maximally: aXXXb', '() => /a.*b/.test("aXXXb")', true],
    ['greedy * matches maximally: ab', '() => /a.*b/.test("ab")', true],
    ['greedy * matches maximally: a', '() => /a.*b/.test("a")', false],
    ['lazy *? matches minimally: aXXXb', '() => /a.*?b/.test("aXXXb")', true],
    ['lazy *? matches minimally: ab', '() => /a.*?b/.test("ab")', true],
    ['greedy + requires at least one: aXb', '() => /a.+b/.test("aXb")', true],
    ['greedy + requires at least one: ab', '() => /a.+b/.test("ab")', false],
    // Repetition {n,m}
    ['exact repetition {n}: aaa', '() => /a{3}/.test("aaa")', true],
    ['exact repetition {n}: aa', '() => /a{3}/.test("aa")', false],
    ['exact repetition {n}: aaaa', '() => /a{3}/.test("aaaa")', true],
    ['range repetition {n,m}: aa', '() => /a{2,4}/.test("aa")', true],
    ['range repetition {n,m}: aaaa', '() => /a{2,4}/.test("aaaa")', true],
    ['range repetition {n,m}: a', '() => /a{2,4}/.test("a")', false],
    ['open-ended {n,}: aa', '() => /a{2,}/.test("aa")', true],
    ['open-ended {n,}: aaaaa', '() => /a{2,}/.test("aaaaa")', true],
    ['open-ended {n,}: a', '() => /a{2,}/.test("a")', false],
    // Anchors
    ['^ and $ together: exact', '() => /^exact$/.test("exact")', true],
    ['^ and $ together: not exact', '() => /^exact$/.test("not exact")', false],
    ['^ and $ together: exactly', '() => /^exact$/.test("exactly")', false],
    ['anchor with quantifier: aaaa', '() => /^a+$/.test("aaaa")', true],
    ['anchor with quantifier: aaab', '() => /^a+$/.test("aaab")', false],
    ['anchor with quantifier: empty', '() => /^a+$/.test("")', false],
    // Alternation edge cases
    ['multi-branch alternation: baz', '() => /foo|bar|baz/.test("baz")', true],
    ['multi-branch alternation: qux', '() => /foo|bar|baz/.test("qux")', false],
    ['alternation with anchors: cat', '() => /^(cat|dog)$/.test("cat")', true],
    ['alternation with anchors: catdog', '() => /^(cat|dog)$/.test("catdog")', false],
    // Nested groups
    ['nested quantified groups: ababab', '() => /(ab)+/.test("ababab")', true],
    ['nested quantified groups: abc', '() => /(ab)+/.test("abc")', true],
    ['nested quantified groups: ba', '() => /(ab)+/.test("ba")', false],
    ['non-capturing group: ababc', '() => /(?:ab)+c/.test("ababc")', true],
    ['non-capturing group: abc', '() => /(?:ab)+c/.test("abc")', true],
    ['non-capturing group: ac', '() => /(?:ab)+c/.test("ac")', false],
    // Character class edge cases
    ['char class with special chars: dot', '() => /[.+*?]/.test(".")', true],
    ['char class with special chars: x', '() => /[.+*?]/.test("x")', false],
    ['negated class with range: a', '() => /[^0-9]/.test("a")', true],
    ['negated class with range: 5', '() => /[^0-9]/.test("5")', false],
  ])
})

test('regex stress: \\w \\d \\s combinations', async () => {
  is(await evaluate('/\\w+\\s\\w+/.test("hello world")'), true)
  is(await evaluate('/\\w+\\s\\w+/.test("hello")'), false)
  is(await evaluate('/\\d+\\.\\d+/.test("3.14")'), true)
  is(await evaluate('/\\d+\\.\\d+/.test("314")'), false)
})

test('regex stress: word boundary / dot / empty alternation', () => {
  cases([
    ['word boundary: a word here', '() => /\\bword\\b/.test("a word here")', true],
    ['word boundary: password', '() => /\\bword\\b/.test("password")', false],
    ['word boundary: wordy', '() => /\\bword\\b/.test("wordy")', false],
    ['dot does not match newline: axb', '() => /a.b/.test("axb")', true],
    ['dot does not match newline: aXb', '() => /a.b/.test("aXb")', true],
    ['empty alternation branch: b', '() => /a|/.test("b")', true],
    ['empty alternation branch: a', '() => /a|/.test("a")', true],
  ])
})

// Real-world patterns

test('regex stress: integer pattern', async () => {
  is(await evaluate('/^-?\\d+$/.test("42")'), true)
  is(await evaluate('/^-?\\d+$/.test("-7")'), true)
  is(await evaluate('/^-?\\d+$/.test("3.14")'), false)
  is(await evaluate('/^-?\\d+$/.test("")'), false)
})

test('regex stress: real-world patterns / lookahead / search / split', () => {
  cases([
    // Real-world patterns
    ['hex color: valid lowercase', '() => /^#[0-9a-f]{6}$/.test("#ff00aa")', true],
    ['hex color: uppercase rejected', '() => /^#[0-9a-f]{6}$/.test("#FF00AA")', false],
    ['hex color: too short', '() => /^#[0-9a-f]{6}$/.test("#fff")', false],
    ['simple identifier: leading underscore', '() => /^[a-zA-Z_]\\w*$/.test("_foo123")', true],
    ['simple identifier: leading digit rejected', '() => /^[a-zA-Z_]\\w*$/.test("123abc")', false],
    ['simple identifier: single letter', '() => /^[a-zA-Z_]\\w*$/.test("x")', true],
    ['IP-like pattern: full', '() => /^\\d+\\.\\d+\\.\\d+\\.\\d+$/.test("192.168.1.1")', true],
    ['IP-like pattern: incomplete', '() => /^\\d+\\.\\d+\\.\\d+\\.\\d+$/.test("192.168.1")', false],
    // Lookahead
    ['positive lookahead: matches', '() => /\\d+(?=px)/.test("100px")', true],
    ['positive lookahead: no match', '() => /\\d+(?=px)/.test("100em")', false],
    ['negative lookahead: no px', '() => /\\d+(?!px)/.test("100em")', true],
    ['negative lookahead: not followed by bar', '() => /foo(?!bar)/.test("foobaz")', true],
    ['negative lookahead: followed by bar rejected', '() => /foo(?!bar)/.test("foobar")', false],
    ['search finds correct position: middle', '() => "abc def ghi".search(/def/)', 4],
    ['search finds correct position: no match', '() => "xxxxx".search(/y/)', -1],
    ['search finds correct position: at start', '() => "aaa".search(/a/)', 0],
    ['split with multi-char separator', '() => "a::b::c".split(/::/).length', 3],
    ['split at start/end', '() => "1abc2".split(/\\d/).length', 3],
  ])
})

test('regex stress: replace no match returns original', () => {
  is(evalStr('"hello".replace(/xyz/, "!")'), 'hello')
})

test('regex stress: replace at boundaries', () => {
  is(evalStr('"abc".replace(/^/, "X")'), 'Xabc')
  is(evalStr('"abc".replace(/$/, "X")'), 'abcX')
})

test('regex stress: backtracking', () => {
  cases([
    // First branch "ab" matches at pos 0, but full pattern needs "abc"; must
    // backtrack to try "a" branch.
    ['backtracking in alternation', '() => /(ab|a)c/.test("ac")', true],
    // .* greedily consumes all, then backtracks to match trailing 'c'.
    ['greedy backtrack: abc', '() => /^.*c$/.test("abc")', true],
    ['greedy backtrack: abd', '() => /^.*c$/.test("abd")', false],
  ])
})

// new RegExp() with literal pattern
// `new RegExp("[a-z]+")` and `new RegExp("foo", "i")` lower to the same path
// as `/[a-z]+/` and `/foo/i`. Dynamic patterns can't be compiled at build time
// and must surface a clean error.

test('new RegExp() with literal pattern', () => {
  const r = jz(`export let f = (s) => { let re = new RegExp("[a-z]+"); return re.test(s) }`)
  const m = r.memory
  is(r.exports.f(m.String('abc')), true)
  is(r.exports.f(m.String('123')), false)
})

test('new RegExp() with literal flags', () => {
  const r = jz(`export let f = (s) => { let re = new RegExp("foo", "i"); return re.test(s) }`)
  const m = r.memory
  is(r.exports.f(m.String('FOO')), true)
  is(r.exports.f(m.String('BAR')), false)
})

test('regex: exec /g loop collects all matches', () => {
  // JS oracle: while ((m = /ab/g.exec(s))) loop → 3 matches in 'ab cd ab ef ab'
  // Before fix: lastIndex never advanced → infinite loop (count hit safety limit)
  const r = jz(`
    let re = /ab/g
    export let f = (s) => {
      let count = 0, m = re.exec(s)
      while (m !== null) { count++; if (count > 10) return -1; m = re.exec(s) }
      return count
    }
  `)
  const mem = r.memory
  is(r.exports.f(mem.String('ab cd ab ef ab')), 3)  // JS gives 3
  is(r.exports.f(mem.String('xabx')), 1)             // 1 match
  is(r.exports.f(mem.String('no match here')), 0)    // 0 matches; also resets lastIndex
  // After reset, a subsequent call should start fresh
  is(r.exports.f(mem.String('ab')), 1)
})

test('regex: source writes to lastIndex set the exec cursor', () => {
  const { g } = jz(`let re = /a/g; export let g = () => { re.lastIndex = 2; return re.exec('aXa').index }`).exports
  is(g(), 2, 'a write moves the cursor the next exec starts from')
  const { h } = jz(`export let h = () => { const re = /a/g; re.lastIndex = -3; return re.lastIndex }`).exports
  is(h(), -3, 'the written value reads back as is; exec applies ToLength to it')
  const { f } = jz(`let o = { lastIndex: 0 }; o.lastIndex = 2; export let f = () => o.lastIndex`).exports
  is(f(), 2, 'ordinary object properties named lastIndex remain writable')
})

test('regex: exec /g lastIndex advances correctly', () => {
  // lastIndex should advance to end of each match
  const r = jz(`
    let re = /\\d+/g
    export let f = (s) => {
      let total = 0, m = re.exec(s)
      while (m !== null) {
        total += m[0].length
        if (total > 100) return -1
        m = re.exec(s)
      }
      return total
    }
  `)
  const mem = r.memory
  // '12 345 6' → matches '12'(len 2), '345'(len 3), '6'(len 1) → total 6
  const jsOracle = (() => { const re = /\d+/g, s = '12 345 6'; let t = 0, m; while ((m = re.exec(s))) t += m[0].length; return t })()
  is(r.exports.f(mem.String('12 345 6')), jsOracle)
})

test('regex: \\s matches VT (\\x0B) and FF (\\x0C)', () => {
  // JS: /\s/.test('\x0B') === true, /\s/.test('\x0C') === true
  // Before fix: only matched SP TAB LF CR
  const r = jz(`export let f = (s) => /\\s/.test(s)`)
  const mem = r.memory
  is(r.exports.f(mem.String('\x0B')), true)  // VT — was false before fix
  is(r.exports.f(mem.String('\x0C')), true)  // FF — was false before fix
  is(r.exports.f(mem.String(' ')),   true)   // SP still matches
  is(r.exports.f(mem.String('\t')),  true)   // TAB still matches
  is(r.exports.f(mem.String('\n')),  true)   // LF still matches
  is(r.exports.f(mem.String('\r')),  true)   // CR still matches
  is(r.exports.f(mem.String('a')),   false)  // non-whitespace still fails
})

test('regex: \\s class / split on VT and FF', () => {
  cases([
    // \s inside character class should also get VT/FF
    ['[\\s] class also matches VT and FF: VT', '(s) => /[\\s]/.test(s)', true, '\x0B'],
    ['[\\s] class also matches VT and FF: FF', '(s) => /[\\s]/.test(s)', true, '\x0C'],
    // 'a\x0Bb'.split(/\s+/) in JS → ['a', 'b'] (VT is whitespace)
    ['split on \\s+ splits on VT and FF: VT', '(s) => s.split(/\\s+/).length', 2, 'a\x0Bb'],
    ['split on \\s+ splits on VT and FF: FF', '(s) => s.split(/\\s+/).length', 2, 'a\x0Cb'],
  ])
})

test('regex: replace with a function replacer (single + /g)', () => {
  const run = src => jz(src).exports.f
  is(run('export let f = (s) => s.replace(/l/, (m) => m.toUpperCase())')('hello'),
    'hello'.replace(/l/, m => m.toUpperCase()))        // 'heLlo' — first match
  is(run('export let f = (s) => s.replace(/l/g, (m) => m.toUpperCase())')('hello'),
    'hello'.replace(/l/g, m => m.toUpperCase()))        // 'heLLo' — all matches
  is(run('export let f = (s) => s.replace(/[aeiou]/g, (v) => "[" + v + "]")')('hello'),
    'hello'.replace(/[aeiou]/g, v => '[' + v + ']'))    // 'h[e]ll[o]'
  is(run('export let f = (s) => s.replace(/z/g, (m) => m)')('hello'),
    'hello'.replace(/z/g, m => m))                       // no match → unchanged
})

test('regex: replace callback receives capture groups + offset + string (ES 22.1.3.19)', () => {
  const run = src => jz(src).exports.f
  is(run('export let f = (s) => s.replace(/Q([0-9a-fA-F]{4})/g, (m, p, o, str) => m + "|" + p + "|" + o + "|" + str)')('xQ0041y'),
    'xQ0041y'.replace(/Q([0-9a-fA-F]{4})/g, (m, p, o, str) => m + '|' + p + '|' + o + '|' + str))
  // Unmatched alternation group arrives as undefined (the decodeIdent shape).
  is(run('export let f = (s) => s.replace(/Q\\{([0-9a-fA-F]+)\\}|Q([0-9a-fA-F]{4})/g, (m, b, p) => String.fromCodePoint(parseInt(b || p, 16)))')('AQ0042B'),
    'AQ0042B'.replace(/Q\{([0-9a-fA-F]+)\}|Q([0-9a-fA-F]{4})/g, (m, b, p) => String.fromCodePoint(parseInt(b || p, 16))))
  // Optional group unmatched mid-string; non-/g replaces the first match only.
  is(run('export let f = (s) => s.replace(/X(b)?/, (m, g) => "[" + (g === undefined ? "-" : g) + "]")')('aXbXc'),
    'aXbXc'.replace(/X(b)?/, (m, g) => '[' + (g === undefined ? '-' : g) + ']'))
  is(run('export let f = (s) => s.replace(/X(b)?/g, (m, g) => "[" + (g === undefined ? "-" : g) + "]")')('aXbXcX'),
    'aXbXcX'.replace(/X(b)?/g, (m, g) => '[' + (g === undefined ? '-' : g) + ']'))
  // String-search callback form gets (match, offset, string).
  is(run('export let f = (s) => s.replace("world", (m, o, str) => m.toUpperCase() + "@" + o + "/" + str.length)')('hello world'),
    'hello world'.replace('world', (m, o, str) => m.toUpperCase() + '@' + o + '/' + str.length))
})

test('regex: quantifier capture reset / \\uXXXX escapes', () => {
  cases([
    // A later iteration matching the OTHER alternation branch clears the group.
    ['quantifier attempts reset contained captures (ES RepeatMatcher): alternation clears group',
      '(s) => { let m = /(?:(a)|b)+/.exec(s); return typeof m[1] }', 'undefined', 'ab'],
    // A failed extra attempt restores the last successful iteration's capture.
    ['quantifier attempts reset contained captures (ES RepeatMatcher): failed attempt restores capture',
      '(s) => { let m = /(b)+x/.exec(s); return m[1] }', 'b', 'bbx'],
    // Failed-branch partial writes must not leak into later matches (/g walk).
    ['quantifier attempts reset contained captures (ES RepeatMatcher): failed-branch writes do not leak',
      '(s) => s.replace(/(a)(z)?|X/g, (m, g1, g2) => "[" + g1 + "," + g2 + "]")',
      'abXcd'.replace(/(a)(z)?|X/g, (m, g1, g2) => '[' + g1 + ',' + g2 + ']'), 'abXcd'],
    // The pattern atom keeps raw \uHHHH from the parser; decodeIdent normalizes
    // it via IDESC replace — the shape that failed in-kernel before groups flowed.
    ['\\uXXXX escapes in regex literals compile and match: matches', '(s) => /\\u0041B/.test(s) ? 1 : 0', 1, 'xABy'],
    ['\\uXXXX escapes in regex literals compile and match: no match', '(s) => /\\u0041B/.test(s) ? 1 : 0', 0, 'xaBy'],
    ['\\uXXXX escapes in regex literals compile and match: class range replace',
      '(s) => s.replace(/[\\u0030-\\u0039]+/g, "#")', 'a12b345c'.replace(/[0-9]+/g, '#'), 'a12b345c'],
  ])
})

test('regex: matchAll collects all matches', () => {
  const run = src => jz(src).exports.f
  is(run('export let f = (s) => [...s.matchAll(/\\d+/g)].length')('a1b22c333'), 3)
  is(run('export let f = (s) => { let o = ""; for (const m of s.matchAll(/\\d+/g)) o = o + m[0] + ","; return o }')('a1b22c333'),
    '1,22,333,')
  // capture groups: each match array carries [full, g1, g2, …]
  is(run('export let f = (s) => { let a = [...s.matchAll(/(\\w)(\\d)/g)]; return a[0][1] + a[0][2] + a[1][1] + a[1][2] }')('a1b2'),
    'a1b2')
  is(run('export let f = (s) => [...s.matchAll(/z/g)].length')('hello'), 0)
})

test('regex: matchAll on an UNTYPED receiver (the generic-twin dispatch)', () => {
  // A receiver the static types can't pin (dyn-table read, typeof-continue
  // narrowing) must still scan: with only the `.string:` emitter registered,
  // the untyped path fell to the dyn-prop probe, yielded undefined, and
  // for-of swallowed it SILENTLY — the self-compile kernel's global-snapshot
  // sweep scanned zero templates (byte-parity divergence root #2).
  const src = `
const table = { a: '(global.set $__heap_end) call $__memgrow', b: () => '(global.set $__heap)' }
export let sweep = () => {
  let out = ''
  for (const name of ['a', 'b', 'c']) {
    let src = table[name]
    if (typeof src === 'function') src = src()
    if (typeof src !== 'string') continue
    for (const m of src.matchAll(/\\(global\\.set \\$([A-Za-z0-9_.$]+)/g)) out += m[1] + ' '
  }
  return out
}`
  for (const optimize of levels(0, 2))
    is(jz(src, { optimize }).exports.sweep(), '__heap_end __heap ', `O${optimize}: untyped receiver scans`)
})

// Sticky /y anchoring + \p rejection + matchAll /g gate (2026-07-10). /y
// previously scanned forward like /g (silently identical); \p{…} silently
// matched the literal text "p{…}"; matchAll without /g scanned like /g instead
// of the spec TypeError.

test('regex: sticky /y anchors at lastIndex, no forward scan', () => {
  is(jz(`let re = /a/y; export let f = () => re.test("ba") ? 1 : 0`).exports.f(), 0)
  is(jz(`let re = /a/y; export let f = () => re.test("ab") ? 1 : 0`).exports.f(), 1)
  // exec advances lastIndex per match; third attempt sits on 'x' and fails
  is(jz(`let re = /\\d/y; export let f = () => {
    let a = re.exec("12x"); let b = re.exec("12x"); let c = re.exec("12x")
    return (a ? 1 : 0) * 100 + (b ? 1 : 0) * 10 + (c ? 1 : 0) }`).exports.f(), 110)
  // /g keeps scanning
  is(jz(`let re = /a/g; export let f = () => re.test("ba") ? 1 : 0`).exports.f(), 1)
})

test('regex: \p property escapes reject (both contexts)', () => {
  // audit-#11 item 7 sub-4 (test:wasm classification): a compile-time error's
  // MESSAGE TEXT does not survive the self-compiled kernel's wasm-ABI round
  // trip — only the error CLASS does (same "internal errors are still codes"
  // boundary the Error-object model documents elsewhere for RUNTIME errors;
  // this is the compile-time-error analog, since the kernel's own compile()
  // call runs the throw INSIDE wasm too). The kernel leg checks SyntaxError
  // fires; native additionally pins the exact wording.
  const expected = onKernel() ? new SyntaxError() : /property escape/
  throws(() => jz(`export let f = () => /\\p{L}/.test("a") ? 1 : 0`), expected)
  throws(() => jz(`export let f = () => /[\\p{L}]/.test("a") ? 1 : 0`), expected)
})

test('regex: the set operations of `v` and the flag `d` are refused, a class of characters under `v` is not', () => {
  const said = (text) => onKernel() ? new SyntaxError() : text
  for (const re of ['/[[a-z]--[aeiou]]/v', '/[a&&b]/v', '/[^[ab]]/v', '/[\\q{ab|c}]/v', "new RegExp('[a--b]', 'v')"])
    throws(() => jz(`export let f = () => ${re}.test("a")`), said(/class of classes/), re)
  for (const re of ['/a/d', '/a/gd', "new RegExp('a', 'dg')"]) throws(() => jz(`export let f = () => ${re}.exec("a").index`), said(/flag 'd'/), re)
  cases([
    ['v: escaped marks', '() => /^[a\\-c\\&\\|]+$/v.test("a-&|c")', true], ['v: a range', '() => /^[a-c]+$/v.test("a-c")', false],
    ['v: sets of characters', '() => /^[\\w\\s]+$/v.test("a b")', true], ['v: a pair is one character', '() => /^[\u{10400}-\u{10428}]$/v.test("\u{10410}")', true],
  ])
})

test('regex: matchAll requires /g at compile time', () => {
  throws(() => jz(`export let f = () => "a1".matchAll(/\\d/).length`), /\/g flag/)
  is(jz(`export let f = () => "a1b2".matchAll(/\\d/g).length`).exports.f(), 2)
})

// Named backreferences \k<name> (2026-07-11, Ring 2): resolved at parse time to
// the group's NUMBERED backref node (the VM's existing \1-\9 machinery), so
// forward references work and undefined names reject cleanly.
test('regex: \\k<name> named backreferences', () => {
  is(jz(`export let f = () => /(?<a>x)\\k<a>/.test("xx") ? 1 : 0`).exports.f(), 1)
  is(jz(`export let f = () => /(?<a>x)\\k<a>/.test("xy") ? 1 : 0`).exports.f(), 0)
  is(jz(`export let f = () => /(?<q>['"]).*?\\k<q>/.test("say 'hi' ok") ? 1 : 0`).exports.f(), 1)  // quote-matching idiom
  is(jz(`export let f = () => /\\k<a>(?<a>x)/.test("x") ? 1 : 0`).exports.f(), 1)  // forward ref
  // audit-#11 item 7 sub-4: see the property-escapes test above — compile-time
  // error message text doesn't survive the kernel's wasm-ABI round trip.
  throws(() => jz(`export let f = () => /\\k<nope>x/.test("x")`), onKernel() ? new SyntaxError() : /undefined group/)
})

// RegExp.escape (ES2025): spec escape sets over UTF-8 bytes — first-char alnum
// and other-punctuators/space → \xHH (lowercase), SyntaxCharacter+/ → \-prefix,
// t/n/v/f/r → control escapes. Verified against host RegExp.escape.
test('regex: RegExp.escape', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`export let f = () => RegExp.escape("a.b*c")`), '\\x61\\.b\\*c')
  is(j(`export let f = () => RegExp.escape("(hi)|[ok]")`), '\\(hi\\)\\|\\[ok\\]')
  is(j(`export let f = () => RegExp.escape("1a")`), '\\x31a')          // leading digit
  is(j(`export let f = () => RegExp.escape("a\tb")`), '\\x61\\tb')     // real TAB → \t
  is(j(`export let f = () => RegExp.escape("a b'")`), '\\x61\\x20b\\x27')
  is(j(`export let f = () => RegExp.escape("_zZ9")`), '_zZ9')          // non-first alnum passthrough
  is(j(`export let f = () => RegExp.escape("").length`), 0)
})

// The `m` flag (22.2.2.4 Assertion): `^` matches at the input's start and
// after a LineTerminator, `$` at the end and before one (LF, CR, LS, PS);
// without the flag both anchor the input's ends. Reference values are V8's
// for the same expressions (differential below).
test('regex: the m flag makes ^ and $ line anchors', () => {
  if (onKernel()) return
  const src = `export function main() {
    return [/^b/m.test('a\\nb'), 'b\\nb'.match(/^b/gm).length, /b$/m.test('b\\na'), /^b/.test('a\\nb'), /b$/.test('b\\na'),
      'x\\ny\\nz'.replace(/^/gm, '-'), /^$/m.test('a\\n\\nb'), /^a$/m.test('a'), 'ab\\r\\ncd'.match(/^c/m) !== null, 'a\\u2028b'.match(/^b/m) !== null]
  }`
  const want = [/^b/m.test('a\nb'), 'b\nb'.match(/^b/gm).length, /b$/m.test('b\na'), /^b/.test('a\nb'), /b$/.test('b\na'),
    'x\ny\nz'.replace(/^/gm, '-'), /^$/m.test('a\n\nb'), /^a$/m.test('a'), 'ab\r\ncd'.match(/^c/m) !== null, 'a\u2028b'.match(/^b/m) !== null]
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.main(), want, `O${optimize}`)
})


test('regex: alternatives retry the continuation and retain capture boundaries', () => {
  const patterns = [
    /^(i32|i64|f32|f64|v128|i8x16|i16x8|i32x4|i64x2|f32x4|f64x2)\./,
    /^(a|ab)c$/, /^(?:a|ab)c$/, /^((a)|(ab))c$/, /^(|a)b$/,
    /^(a(b|bc)|ab)cd$/, /^(a+|ab)c$/, /^(a|ab)(c|cd)e$/,
  ]
  const inputs = ['', 'f64.add', 'f64x2.add', 'i32x4.add', 'v128.load', 'f64x2',
    'ac', 'abc', 'b', 'ab', 'abccd', 'abcd', 'aabc', 'aaac', 'abcde']
  for (const re of patterns) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(`export function f(s){const m=${re}.exec(s);return m?Array.from(m):null}`, { optimize }).exports
    for (const s of [...inputs, 'abc', 'abc', 'ac']) is(f(s), re.exec(s) ? Array.from(re.exec(s)) : null, `${re}: ${s}`)
  }
})

// A regex is a literal's layout among many: one jump table over the layout ids
// answers it (module/regex.js `__is_regexp`), not a test per literal, which
// every dynamic store, missed read and string conversion paid.
test('regex: a receiver is tested as a regex in one lookup, however many literals', () => {
  const src = `const rs = [/a+/g, /b(c)?/i, /^d$/m, /e/s, /f/y, /g/u, /x/gimsuy]
  const objs = [{ source: 'not' }, [1, 2], 'str', 5, { flags: 'zz', lastIndex: 3 }]
  const keys = ['source', 'flags', 'global', 'ignoreCase', 'multiline', 'dotAll', 'sticky', 'unicode', 'hasIndices', 'lastIndex', 'other']
  export const reads = (n) => { let out = ''; for (const r of rs) for (const k of keys) out += k + '=' + String(r[k]) + ';'; for (const o of objs) for (const k of keys) out += String(o?.[k]) + ','; return out.slice(n, n + 60) + out.length }
  export const tests = (n) => { let s = ''; for (const r of [...rs, ...objs]) s += (r instanceof RegExp) + Object.prototype.toString.call(r); return s.slice(n) }
  export const writes = (n) => { let ok = 0, threw = 0; const k = n % 2 ? 'source' : 'global'
    for (const r of rs) { try { r[k] = 'x'; ok++ } catch (e) { threw++ } r['lastIndex'] = n; r['mine' + n] = 1 }
    for (const o of objs) { try { if (typeof o === 'object') o[k] = 'y'; ok++ } catch (e) { threw++ } }
    return ok * 100 + threw * 10 + rs[0].lastIndex + (rs[1]['mine' + n] ?? 0) }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const ex = jz(src, { optimize }).exports, ref = oracle(src)
    // one module on each side, called in the same order: the writes persist
    for (const n of [0, 1, 7]) for (const f of ['reads', 'tests', 'writes']) is(ex[f](n), ref[f](n), `${f}(${n}) O${optimize}`)
  }
  const wat = compile(src, { optimize: 2, wat: true })
  const isRe = wat.split(/\n(?=  \(func )/).find(p => /\(func \$__is_regexp\b/.test(p)) ?? ''
  is(isRe.includes('br_table') && (isRe.match(/i64\.eq/g) ?? []).length === 0, true, 'one jump table, no equality per literal')
})

// A regex held in an array, a field or a Map reads as an OBJECT, whose ToString
// a program with no user toString/valueOf folds to the inherited tag: one that
// makes regexes asks the value's layout at the conversion (ir/coerce.js
// `inheritedObjectString`), so it reads its source and flags, as with the
// ToPrimitive prelude a user method links.
test('regex: a regex held in a container converts to its source and flags', () => {
  const body = `const rs = [/a+/g, /b/i], holder = { re: /o+/m, list: [/t/y] }, m = new Map([[1, /k/s]])
  const pick = (i) => rs[i]
  export const conv = () => [String(rs[0]), rs[1] + '', \`\${holder.re}\`, 'x' + holder.list[0], String(m.get(1)),
    String(pick(1)), rs[0] + 1, +rs[1], rs[0] == '/a+/g', rs.map(String).join(), [...rs].map(r => \`\${r}\`).join(' ')]
  export const keys = () => { const o = {}; o[rs[1]] = 1; o[holder.re] = 2; return Object.keys(o) }
  export const plain = () => { const ps = [{ x: 1 }]; return [String(ps[0]), ps[0] + '', \`\${{ y: 2 }}\`] }
  export const loop = () => { let s = ''; for (const r of rs) s += String(r) + ';'; return s }`
  const withMethod = `const tok = { toString() { return 'tok' } }\n${body}\nexport const own = () => [String(tok), \`\${tok}\`]`
  for (const src of [body, withMethod]) {
    const ref = oracle(src)
    for (const optimize of levels(0, 2, 'speed', 'size')) {
      const ex = jz(src, { optimize }).exports
      for (const f of Object.keys(ref)) is(ex[f](), ref[f](), `${f} O${optimize}${src === body ? '' : ' (with toString)'}`)
    }
  }
  // A program that makes no regex keeps the inherited tag a constant.
  const wat = compile(`const ps = [{ x: 1 }]\nexport const f = () => String(ps[0])`, { optimize: 2, wat: true })
  is(/\$__is_regexp\b/.test(wat), false, 'no regex test without regexes')
})

// The temporary a function holds a regex in ahead of the arms of a call is that function's own: one of the same name in
// another function held a string, and `s.replace(p, …)` there replaced what the first one's regex matches.
test('regex: a temporary that holds one is known in its own function alone', () => {
  const some = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('')
  const src = `let n = 0; const f = (x) => { n++; return x }
const own = { replace(p, q) { return 'own' + q }, replaceAll(p, q) { return 'all' + q } }
const pick = new Map([['o', own], ['s', 'abcb']])
${some(4, m => `export const held${m} = (k) => { const s = pick.get(k); return ''${some(m + 1, () => ` + s.replace(/b/, f('X'))`)} }\n`)}
${some(10, i => `export const b${i} = (k, p) => { const s = pick.get(k); let u = 0; ${some(i, j => `u += [k, ${j}].length; `)}return s.replace(p, f('Y')) + u }
export const c${i} = (k, p) => { const s = pick.get(k); let u = 0; ${some(i, j => `u += (f(k) + ${j}).length; `)}return s.replaceAll(p, f('Z')) + u }\n`)}
export const run = (p) => { let r = ''; for (const k of ['s', 'o']) r += ''${some(4, m => ` + held${m}(k)`)}${some(10, i => ` + b${i}(k, p) + c${i}(k, p)`)}; return r + n }`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.run('c'), oracle(src).run('c'), `level ${optimize}`)
})
