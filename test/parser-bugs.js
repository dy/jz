import { execFileSync } from 'node:child_process'
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { isDestructurePat } from '../jzify/hoist-vars.js'
import { parse } from '../src/parse.js'
import { levels, onKernel } from './_matrix.js'
import { agreeScript, jz, compile, oracle } from './util.js'

test('line comments stop at every line terminator without rewriting literal text', () => {
    for (const newline of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
        const src = `// first${newline}export function f() {
            let value = 1; // second${newline}value += 2;
            /* block${newline}comment */ return value
        }
        export function stop() { return // no return value${newline}7 }`
        const m = jz(src).exports
        is(m.f(), 3, `comment terminator ${JSON.stringify(newline)}`)
        is(m.stop(), undefined, 'a comment line break ends return')
    }
    for (const newline of ['\u2028', '\u2029']) {
        const src = `export function f() { return ['//a${newline}b', \`/*c${newline}d*/\`] }`
        is(jz(src).exports.f(), [`//a${newline}b`, `/*c${newline}d*/`], 'literal separators remain content')
    }
})

test('unicode identifiers use start and continuation categories', () => {
    for (const name of ['µs', 'ª', 'º', 'π', '日本語', '𐐀', 'a·b', 'á', 'a\u200db', 'a\u200cb']) {
        const src = `export let f = () => { let ${name} = 7; return ${name} }`
        is(jz(src).exports.f(), 7, name)
    }
    for (const name of ['😀', '×', '÷', '·a', '́a', '☀', '\\u{1f600}', '\\u0020']) {
        let error
        try { parse(`let ${name} = 1`) } catch (e) { error = e }
        ok(error, `reject non-identifier ${name}`)
    }
    for (const gap of ['\u00a0', '\ufeff', '\u1680', '\u2009', '\u202f', '\u205f', '\u3000'])
        is(jz(`export${gap}let${gap}f=()=>7`).exports.f(), 7, `space U+${gap.charCodeAt(0).toString(16)}`)
    for (const newline of ['\u2028', '\u2029']) {
        is(jz(`export let f=()=>{return${newline}7}`).exports.f(), undefined, 'line separator ends return')
        is(jz(`export let f=()=>"a${newline}b"`).exports.f(), `a${newline}b`, 'string content stays unchanged')
    }
    is(jz('export let f=()=>{let unit={µs:7};return unit.µs}').exports.f(), 7, 'Unicode property name')
})

test('multiplication after a semicolon preserves parser ASI state', () => {
    for (const gap of ['', ' ', '\n']) {
        const src = `export let f = r => { const q = 1;${gap}const r2 = r*r; return r2 + q }`;
        is(jz(src).exports.f(5), 26);
    }
});

test('bracketless nested conditionals', () => {
    let src = `
        export let f = (a, b) => {
            let res = 0;
            if (a)
                if (b) res = 1;
                else res = 2;
            else
                if (b) res = 3;
                else res = 4;
            return res;
        };
    `;
    let { exports } = jz(src, { env: {} });
    is(exports.f(1, 1), 1);
    is(exports.f(1, 0), 2);
    is(exports.f(0, 1), 3);
    is(exports.f(0, 0), 4);
});

test('bracketless nested conditionals with trailing statements', () => {
    let src = `
        export let f = (a, b) => {
            let res = 0;
            if (a) {
                if (b) res = 1;
                else res = 2;
            } else {
                if (b) res = 3;
                else res = 4;
            }
            return res;
        };
    `;
    let { exports } = jz(src, { env: {} });
    is(exports.f(1, 1), 1);
    is(exports.f(1, 0), 2);
    is(exports.f(0, 1), 3);
    is(exports.f(0, 0), 4);
});

// valid-jz = valid-JS guards (re-audit pass 4)

const rejects = (src, match, opts) => {
    let err
    try { compile(src, opts) } catch (e) { err = e }
    ok(err, `should reject: ${src}`)
    if (match) ok(err.message.includes(match), `error should mention '${match}': ${err && err.message}`)
}

test('object getter/setter lower to accessor slots (PARSE-3)', () => {
    is(jz('export let f = () => { let o = { get x() { return 42 } }; return o.x }').exports.f(), 42)
    is(jz('export let f = () => { let o = { v: 1, set x(v) { this.v = v } }; o.x = 5; return o.v }').exports.f(), 5)
    // Methods, spread, shorthand, plain props must still compile.
    is(jz('export let f = () => { let o = { g() { return 7 } }; return o.g() }').exports.f(), 7)
    is(jz('export let f = () => { let a = 5; let o = { a, b: 2 }; return o.a + o.b }').exports.f(), 7)
})

test('?? mixed with ||/&& without parens rejected (PARSE-4, ES2020)', () => {
    rejects('export let f = () => null ?? 1 || 2', '??')
    rejects('export let f = (a, b, c) => a ?? b && c', '??')
    rejects('export let f = (a, b, c) => a || b ?? c', '??')
    // Parenthesized + non-mixed + destructuring defaults using || stay valid.
    is(jz('export let f = (a, b, c) => a ?? (b || c)').exports.f(7, 0, 0), 7)
    is(jz('export let f = (a, b, c) => (a ?? b) || c').exports.f(0, 5, 9), 9)
    is(jz('export let f = (b, c) => { let [a = b || c] = []; return a }').exports.f(0, 9), 9)
})

test('early errors: scopes, parameters, targets, and control flow reject before jzify', () => {
    rejects('let x; let x;', 'duplicate declaration')
    rejects(`'use strict'; function f(a, a) {}`, 'duplicate parameter')
    rejects('const f = ([a]) => { "use strict"; return a }', 'non-simple')
    rejects('1 = 2', 'assignment target')
    rejects('const x;', 'requires an initializer')
    rejects('break;', 'outside loop')
    rejects('class C { constructor(){} constructor(){} }', 'constructor')
    rejects('class C { #x; m(){ return this.#y } }', 'not declared')
    // Deliberately valid counterexamples: sloppy simple duplicate parameters,
    // nested rest binding patterns, and ordinary for-of declarations.
    ok(compile('function f(a, a){ return a }') instanceof Uint8Array, 'sloppy Script permits simple duplicate params')
    is(jz('let f = ([...{0:x}]) => x; export let g = () => f([7])').exports.g(), 7)
    is(jz('export let g = () => { let s=0; for (const x of [1,2]) s+=x; return s }').exports.g(), 3)
})

test('early errors: accessor strictness and async binding syntax survive unused code', () => {
    rejects('void { get x() { "use strict"; public = 42 } }', 'strict mode')
    rejects('"use strict"; void { set x(v) { public = v } }', 'strict mode')
    rejects('void { set x(eval) { "use strict" } }', 'strict mode')
    rejects('void { set x({v}) { "use strict" } }', 'non-simple parameters')
    rejects('async function f(x = await) {}', 'await')
    rejects('class C { async f(x = await) {} }', 'await')
    rejects('async function f() {\n await using x;\n }', 'initialized identifier')
    rejects('async function f() {\n await using x = null, [] = null;\n }', 'initialized identifier')
    rejects('async function f() { for await (var [x] = 1 of []) {} }', 'uninitialized binding')

    for (const src of [
        'void { get x() { public = 42 } }',
        'void { set x({v}) {} }',
        'async function f() { let using = 1; await using; }',
        'async function f() { let using = 1, x = 2; await using\nx; }',
        'async function f() { for await (var [x] of []) {} }',
        'for (var x = 1 in {}) {}',
    ]) ok(Array.isArray(parse(src)), `valid counterpart: ${src}`)
})

test('early errors: method formals, private pairs and restricted async grammar', () => {
    for (const prefix of ['', 'async ', '*', 'async *'])
        rejects(`void { ${prefix}m(a, a) {} }`, 'duplicate method parameter')
    for (const key of ["'m'", '[1]', '["m"]'])
        rejects(`void { ${key}(a, a) {} }`, 'duplicate method parameter')
    for (const first of ['get #x() {}', 'set #x(v) {}']) {
        const second = first.startsWith('get') ? 'set #x(v) {}' : 'get #x() {}'
        rejects(`class C { ${first} static ${second} }`, 'duplicate private name')
        rejects(`class C { static ${first} ${second} }`, 'duplicate private name')
        for (const prefix of ['', 'static '])
            ok(Array.isArray(parse(`class C { ${prefix}${first} ${prefix}${second} }`)), 'matching private accessor pair')
    }
    for (const gap of ['\n', '\r', '\r\n', '/*\n*/', '\u2028', '\u2029'])
        rejects(`async${gap}(foo) => {}`, 'arrow parameters')
    rejects('f(x) => {}', 'arrow parameters')
    for (const prefix of ['', 'async ']) {
        rejects(`class C extends ${prefix}() => {} {}`)
        rejects(`let C = class extends ${prefix}() => {} {}`)
        ok(Array.isArray(parse(`class C extends (${prefix}() => {}) {}`)), 'parenthesized heritage is syntactically valid')
    }
    rejects('var async; for (async of [1]) {}', 'bare identifier')
    for (const src of [
        'void { m: function(a, a) {} }',
        'void { m: async function(a, a) {} }',
        'void { m(a) { function f(b, b) {} } }',
        'var async; for (async in {}) {}',
        'for (let async of [1]) {}',
        'var async; for ((async) of [1]) {}',
        'async function f() { var async; for await (async of []) {} }',
        'async /* same line */ (x) => x',
    ]) ok(Array.isArray(parse(src)), `valid counterpart: ${src}`)
})

test('early errors: a rest is the last of its list, a spread any of its own', () => {
    is(jz('export let f = (x = [...[]]) => x.length').exports.f(), 0,
      'empty spread without a trailing comma stays valid')
    is(jz('export let f = (x = [...[],]) => x.length').exports.f(), 0,
      'empty spread at the final comma boundary stays valid')
    is(jz('export let f = (x = { a: [...[],] }) => x.a.length').exports.f(), 0,
      'the initializer marker survives nested object and array delimiters')
    is(jz('export let f = ({ x = [...[],] } = {}) => x.length').exports.f(), 0,
      'an object binding default starts expression context at its own nesting depth')
    is(jz('export let f = ([x = [...[],]] = []) => x.length').exports.f(), 0,
      'an array binding default starts expression context at its own nesting depth')
    is(jz('export let f = (x = ([...[],])) => x.length').exports.f(), 0,
      'a parenthesized initializer inherits expression context')
    is(jz('let n = (...x) => x.length; export let f = (x = n(...[],)) => x').exports.f(), 0,
      'call-spread trailing commas remain valid inside an initializer')
    is(jz('export let f = (x = [...[], 1,]) => x[0]').exports.f(), 1,
      'array spread followed by an element and trailing comma stays valid')
    is(jz('let n = (...x) => x.length; export let f = () => n(...[],)').exports.f(), 0,
      'call spread with a trailing comma stays valid')
    is(jz("const base=['for']; export let f=(types=[...base,'switch','switch_typeswitch'])=>types.join(',')").exports.f(),
      'for,switch,switch_typeswitch', 'Porffor default-parameter shape keeps all elements in order')
    is(jz('export let f = ({[([...[],]).length]: x}) => x').exports.f([7]), 7, "a pattern's computed key is an expression")
    is(jz('let n = (...x) => x.length; export let f = () => { n(...[],)\n{}\nreturn 1 }').exports.f(), 1, 'a block behind a call')
    rejects('export let f = (...x,) => x.length', 'rest element must be last')
    rejects('export let f = ([...x,]) => x.length', 'rest element must be last')
    rejects('export let f = ({...x,}) => x', 'rest element must be last')
    rejects('export let f = function (...x,) { return x.length }', 'rest parameter must be last')
})

test('early errors: what a literal is spelled with', () => {
    rejects('export let f = () => 1__0', 'separator')
    rejects('export let f = () => 01n', 'leading zero')
    rejects('export let f = () => /a/gg', 'duplicate regular expression flag')
    rejects('export let f = () => /(?<x>a)(?<x>b)/', 'duplicate regular expression group')
    rejects('export let f = () => `\\xZ`', 'hexadecimal escape in a template')
    rejects('export let f = a => a?.x`tag`', 'optional chain')
    is(jz('export let f = () => 1_000 + 0xFF').exports.f(), 1255)
    is(jz('export let f = () => `line 1\nline 2`.length').exports.f(), 13)
})

test('always-reserved `const` rejected as a binding name (PARSE-6)', () => {
    rejects('export let f = () => { let const = 5; return const }', 'reserved')
    // `let` is a name in sloppy code alone (`for (let in o)`), and no lexical declaration's there
    rejects('export let f = () => { let let = 5; return let }', 'strict mode')
    rejects('let let = 5', "'let' cannot be a lexical binding")
    ok(Array.isArray(parse('var let = 5; for (let in {}) ;')), 'a sloppy name')
    // `const` stays usable as a property name; normal let/const declarations unaffected.
    is(jz('export let f = () => { let o = { const: 7 }; return o.const }').exports.f(), 7)
    is(jz('export let f = () => { let x = 5; const y = 7; return x + y }').exports.f(), 12)
})

test('unparenthesized unary base of ** rejected (PARSE-2, ES2016 §13.6)', () => {
    // Every UnaryExpression base is a JS SyntaxError — precedence is ambiguous.
    rejects('export let f = (x) => -x ** 2', '13.6')
    rejects('export let f = (x) => +x ** 2', '13.6')
    rejects('export let f = (x) => ~x ** 2', '13.6')
    rejects('export let f = (x) => !x ** 2', '13.6')
    rejects('export let f = (x) => typeof x ** 2', '13.6')
    rejects('export let f = (x) => void x ** 2', '13.6')
    // PARSE-2B: `delete` was the one UnaryExpression missing from the guard — it
    // silently compiled before. `delete o[k] ** 2` is a SyntaxError in every JS engine.
    rejects('export let f = (o, k) => delete o[k] ** 2', '13.6')
    // Parenthesizing either side disambiguates → valid in both JS and jz.
    is(jz('export let f = (x) => (-x) ** 2').exports.f(3), 9)
    is(jz('export let f = (x) => -(x ** 2)').exports.f(3), -9)
})

// subscript-10.5.0 parser-core shapes
// Each pin below is the ddmin-reduced shape; the kernel build
// (test/self-compile.js) is the integration-level pin for the same set.

test('i32 param narrow excludes body-mutated params', () => {
    // All-i32 callsites narrowed `a` to i32 while `a += 1` emitted through the
    // f64 assign path → wasm validation error (local.set type clash).
    for (const optimize of levels(false, true)) {
        is(jz('let g = (a) => { a += 1; return a }\nexport let main = () => g(1)', { optimize }).exports.main(), 2)
        is(jz('let g = (a) => { for (let i = 0; i < 3; i++) a += i; return a }\nexport let main = () => g(1)', { optimize }).exports.main(), 4)
    }
})

test('default-param closures are not double-prepped (for-init decl inside)', () => {
    // defFunc re-prepped already-prepped default values; a prepared 5-ary `for`
    // re-entering the 2-ary handler shifted init/cond/step into the wrong slots.
    const src = `const mk = (ops, fn = (a) => { for (let i = 0, d; (d = ops[i++]); ) { if (d === a) return i } return 0 }) => fn
export let main = () => mk([3,4,5])(4)`
    for (const optimize of levels(false, true)) is(jz(src, { optimize }).exports.main(), 2)
})

test('comma sequence carries the last value\'s ptrKind', () => {
    // `return (fn.a = 1, fn)` numeric-converted the raw heap offset — the `,`
    // emitter dropped ptrKind/ptrAux (same class the ternary tagPtr fixed).
    const src = `const mk = (k) => { const fn = (x) => x + k; return (fn.a = 1, fn.b = 2, fn) }
export let main = () => mk(5)(2)`
    for (const optimize of levels(false, true)) is(jz(src, { optimize }).exports.main(), 7)
    is(jz('const mk = (k) => { let o = { v: k }; return (o.a = 1, o.b = 2, o) }\nexport let main = () => mk(5).v').exports.main(), 5)
})

test('ToPropertyKey: runtime non-string keys address their string slot', () => {
    // o[97] ≡ o['97'] (spec ToPropertyKey) — writes stringified (static fold),
    // reads hashed the raw f64 → miss. (UNKNOWN receivers keep the documented
    // lean numeric→array-index read; see module/array.js's numeric-index design
    // note.)
    is(jz('export let main = () => { const o = {}; o[97] = 5; return o["97"] }').exports.main(), 5)
    is(jz('export let main = () => { const o = { x: 1 }; o["97"] = 5; let k = 97; return o[k] === undefined ? 0 : 1 }').exports.main(), 1)
    is(jz('export let main = () => { const o = JSON.parse(\'{"97":5}\'); let k = 97; return o[k] }').exports.main(), 5)
})

test('own prop shadows array builtin on unknown receiver (d.map)', () => {
    // `d.map(a)` on a statically-unknown receiver was hijacked by
    // Array.prototype.map — subscript's descriptor mapper is literally `map`.
    const src = `const find = (ops) => { const d = ops[0]; return d.map(1) }
export let main = () => find([{ op: 'a', map: (x) => x + 41 }])`
    for (const optimize of levels(false, true)) is(jz(src, { optimize }).exports.main(), 42)
    // real arrays keep the builtin
    is(jz('const f = (a) => a.map((x) => x * 2)\nexport let main = () => f([1,2,3])[2]').exports.main(), 6)
})

test('flattenFuncNamespaces rewrites fn.defaults too (parse.id through dispatch)', () => {
    // The func-prop SRoA dissolved `parse.id` writes into a module global but
    // missed reads inside DEFAULT-PARAM closures → the read stayed on the
    // dyn-table path → undefined → subscript's word-guard collapsed and `init`
    // lexed as `in`+`it`. Three-module shape: define+expando, rewrap, dispatch.
    const code = `import { parse, lookup, binary } from './m1.js'
import './m2.js'
export let main = () => {
  parse('init()')
  const h = lookup[105]
  const r = h ? h('x', 0, 0) : -1
  return r === undefined ? 0 : (Array.isArray(r) ? 100 : 1)
}`
    const modules = {
        './m1.js': `export let idx = 0, cur = ''
export const parse = (s) => { cur = s; idx = 0; return 0 }
parse.id = c => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 36 || c == 95
export const lookup = [], prec = {}
const token = (op, p, map, c = op.charCodeAt(0)) => register({
  op, l: op.length, p: prec[op] = !lookup[c] && prec[op] || p, map,
  word: op.toUpperCase() !== op, kw: false
})
export const binary = (op, p) => token(op, p, (a, b) => a && (b = 777) && [op, a, b])
const dispatch = (ops, tail, fn = (a, curPrec, curOp, from = idx, r, d, i) => {
  for (i = 0; (d = ops[i++]);) {
    if (d.kw && a) continue;
    if (curOp ? d.op !== curOp :
      !((d.l < 2 || (d.op.charCodeAt(1) === cur.charCodeAt(idx + 1) && (d.l < 3 || cur.substr(idx, d.l) === d.op))) &&
        (!d.word || !parse.id(cur.charCodeAt(idx + d.l))) &&
        (curOp = d.op))) continue;
    if (curPrec >= d.p) continue;
    idx += d.l;
    if (r = d.map(a)) return r;
    idx = from, curOp = 0;
  }
  return tail ? tail(a, curPrec, curOp) : undefined;
}) => (fn.ops = ops, fn.tail = tail, fn)
const register = (d, c = d.op.charCodeAt(0), fn = lookup[c]) =>
  lookup[c] = (fn && fn.ops) ? dispatch([d, ...fn.ops], fn.tail) : dispatch([d], fn)
binary('in', 10)
binary('instanceof', 10)`,
        './m2.js': `import { parse } from './m1.js'
const id = parse.id
parse.id = c => id(c)`,
    }
    // 0 = word-guard rejected 'in' inside 'init' (correct); 100 = the in-split bug
    is(jz(code, { modules }).exports.main(), 0)
})

test('for-in/of heads: assignment/sequence sources re-associate', () => {
    // subscript ≤10.5.0 grouped `for (s in cm = x)` as `(s in cm) = x`; the
    // statement layer re-associates (10.5.1 fixes the parser too — this pins
    // jz's own defense for the shape class).
    is(jz('export let main = () => { let cm, s, r = 0; for (s in cm = {a:1,b:2}) r++; return r * 10 + cm.a }').exports.main(), 21)
    is(jz('export let main = () => { let a, v, r = 0; for (v of a = [1,2,3]) r += v; return r + a.length }').exports.main(), 9)
    is(jz('export let main = () => { let s, k = 0, r = 0; for (s in (k = 5, {m:1,n:2})) r++; return r * 10 + k }').exports.main(), 25)
})

test('isDestructurePat: element-access target is not a destructuring pattern (arity, not tag alone)', () => {
    // The exact shape confusion: both share op '[]', disambiguated only by length.
    ok(!isDestructurePat(['[]', 'arr', [null, 0]]), 'arr[0] (element access, length 3) is not a pattern')
    ok(!isDestructurePat(['[]', 'arr', 'i']), 'arr[i] (element access, length 3) is not a pattern')
    ok(isDestructurePat(['[]', [',', 'a', 'b']]), '[a,b] (2-elem pattern, length 2) is still a pattern')
    ok(isDestructurePat(['[]', 'a']), '[a] (1-elem pattern, length 2) is still a pattern')
    ok(isDestructurePat(['{}', 'a']), '{a} (object pattern) is still a pattern — untouched by the fix')
})

test('element-assignment target is never mistaken for a destructuring pattern', () => {
    // Native jzify happened to reconstruct byte-identical IR for the simple
    // receiver-name + literal-index shape either way (the wrong pattern-walk and
    // the right generic-transform fallback are both no-ops here) — masking the
    // misclassification natively. The self-compiled kernel exercises the (wrong)
    // pattern-walk's own compiled path and throws "expected emitted IR value …
    // got empty value" (src/ir.js asF64) for ANY bracket-assignment with this
    // shape — typed array, plain array, or plain-object dynamic key alike.
    // (charter repro, minimally reduced from `samples[j] > 0`'s enclosing program)
    is(jz('export let main = () => { const s = new Float64Array(5); s[0] = 3; return s[0] }').exports.main(), 3)
    is(jz('export let main = () => { const a = [1, 2]; a[0] = 9; return a[0] }').exports.main(), 9)
    is(jz('export let main = () => { const h = {}; let k = "x"; h[k] = 9; return h[k] }').exports.main(), 9)
    is(jz('export let f = (samples, j) => samples[j] > 0\nexport let main = () => { const s = new Float64Array(5); s[0] = 3; return f(s, 0) | 0 }').exports.main(), 1)
    // Destructuring assignment (a genuine pattern target) must stay unaffected.
    is(jz('export let main = () => { let a, b; [a, b] = [1, 2]; return a * 10 + b }').exports.main(), 12)
    is(jz('export let main = () => { let a; [a] = [7]; return a }').exports.main(), 7)
})

// ── emit.js 'return' handler: ternary-duplicated emit() call (fresh-corpus invalid-wasm hunt) ──
// `dist/jz.wasm` compiled the bench corpus to genuinely INVALID wasm: "type error in return[0]:
// expected f64, got i32", identical signature on every case (mat4, json, sort, crc32, bitwise,
// callback, …). Behaviorally identical in JS (same AST subtree, one call happens either way) — but
// the SELF-COMPILED kernel, at every self-compile build level (0/1/2) and every runtime optimize
// level, drops the rebox on the taken arm's result. compile/index.js's sibling call site (`const
// ir = emit(body); … ptrKind != null ? asPtrOffset(ir, …) : asParamType(ir, …)`) already
// materializes the call to a local first and was never affected — mirroring that shape in
// emit.js's 'return' handler is the fix.
test('return-statement rebox: i32 tail in an unnarrowed (mixed-tail) function converts to f64', () => {
    // Mixed return kinds (one f64 tail, one i32-shaped `|0` tail) is the natural way a
    // function's result stays unnarrowed while still needing the i32→f64 return-site rebox —
    // no contrived call-graph tricks required.
    is(jz('export let f = (x, c) => { if (c) return x; return (x * 1000) | 0 }').exports.f(3.5, 0), 3500)
    is(jz('export let f = (x, c) => { if (c) return x; return (x * 1000) | 0 }').exports.f(3.5, 1), 3.5)
    // NOTE: a bare `return;` on one path (hasBareReturn) ALSO blocks narrowing the same way,
    // and is fixed the same way through THIS handler — but `export let f = (x, c) => { if
    // (c) return; return (x*1000)|0 }` still traps ("memory access out of bounds") through the kernel at runtime
    // level 2, on the untouched pre-fix kernel too (confirmed via a clean A/B) — a separate, deeper, PRE-EXISTING
    // self-compile bug in the level-2 inliner's interaction with the boundary i64-carrier wrapper for a 2nd exported
    // param, not this session's fix or regression. Left OPEN. charter repro: minimally reduced from bench/mat4 +
    // bench/_lib/benchlib.js's `medianUs`/ `printResult` pair — a same-named PARAMETER elsewhere in the program
    // (`printResult`'s `medianUs` param, used in a template literal) marks the top-level `medianUs` function the
    // address-taken census (scope-blind name match, a separate harmless pessimization), so its `(expr) | 0` tail
    // stays unnarrowed exactly like the mixed-tail case above.
    is(jz(`
        const medianUs = (samples) => { return samples[0] | 0 }
        const printResult = (medianUs) => String(medianUs)
        export let main = () => medianUs([3.5])
    `).exports.main(), 3)
})

test('?.() on a statically-lifted func-prop direct-calls (dead-write-drop pair)', () => {
    // The drop-dead-write plan assumes `f.prop(...)` call sites lower to direct
    // calls; the `?.()` emitter lacked that static arm, so the write was dropped
    // AND the read went to the never-written dyn table → undefined.
    const src = `const p = (s) => s
p.step = (x) => x * 2
export let main = () => p.step?.(21)`
    for (const optimize of levels(false, true)) is(jz(src, { optimize }).exports.main(), 42)
    // nullish/unknown shapes keep short-circuiting
    is(jz('const p = (s) => s\nexport let main = () => p.nope?.(1) === undefined ? 1 : 0').exports.main(), 1)
    is(jz('let f = null\nexport let main = () => f?.() === undefined ? 1 : 0').exports.main(), 1)
})

test('shadow contract: schema-slot writes stay visible to dyn reads (loop-minted closures)', () => {
    const src = (settleBody) => `
        let mt = []
        let mk = () => { let p = { st: 0, val: undefined, cbs: [], then: undefined }; p.then = (ok) => { let q = mk(); if (p.st > 0) { let v = p.val; mt.push(() => { q.st = 1; q.val = ok(v) }) } else p.cbs.push((v) => { q.st = 1; q.val = ok(v) }); return q }; return p }
        let settle = (p, v) => { ${settleBody} }
        let g = () => { let p = mk(); settle(p, 4); return p }
        export let f = () => { let q = g().then((v) => v + 1); while (mt.length > 0) { let cb = mt.shift(); cb() } return q.val }`
    // control: no loop-minted closure
    is(jz(src('p.st = 1; p.val = v')).exports.f(), 5)
    // regression pin: identical flow + a (never-entered) loop minting closures
    is(jz(src('p.st = 1; p.val = v; let cbs = p.cbs; for (let i = 0; i < cbs.length; i++) { let cb = cbs[i]; mt.push(() => cb(v)) }')).exports.f(), 5)
})

test('shadow contract: exported state-mutating closure keeps sibling closures fresh', () => {
    const src = (kw) => `
        let mt = []
        let sq = []
        ${kw} let drain = () => { while (mt.length > 0 || sq.length > 0) { while (mt.length > 0) { let cb = mt.shift(); cb() } if (sq.length > 0) { let p = sq.shift(); let cbs = p.cbs; p.cbs = []; let st = p.st; let v = p.val; for (let i = 0; i < cbs.length; i++) { let cb = cbs[i]; cb(st, v) } } } }
        let mkp = () => { let p = { pp: 1, st: 0, val: undefined, cbs: [], then: undefined }; p.then = (ok) => { let q = mkp(); sub(p, (st, v) => { q.st = 1; q.val = ok(v) }); return q }; return p }
        let sub = (p, h) => { if (p.st > 0) { let st = p.st, v = p.val; mt.push(() => h(st, v)) } else p.cbs.push(h) }
        let settle = (p, st, v) => { if (p.st > 0) return; p.st = st; p.val = v; if (p.cbs.length > 0) sq.push(p) }
        let res = (v) => { let p = mkp(); settle(p, 1, v); return p }
        export let f = () => { let q = res(4).then((v) => v + 1); drain(); return q.val }`
    is(jz(src('')).exports.f(), 5)       // unexported drain
    is(jz(src('export')).exports.f(), 5)
})

test('shadow contract: async modules with an indexed array loop survive the optimizer', () => {
    const SRC = `let hitFlag = 0
let mark = (e) => { hitFlag = 1 }
export let check = () => hitFlag
let cmp = (a, b, m) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw m }
export let go = () => { (async () => 42)().then((v) => { mark() }, mark); return 1 }`
    for (const optimize of levels(false, 1, true)) {
        const inst = jz(SRC, { optimize })
        inst.exports.go()
        is(inst.exports.check(), 1, `optimize:${optimize}`)
    }
})

test('shadow contract: string-index assign of a schema key mirrors for prehashed dot reads', () => {
    const src = (assign) => `
        let mk = (nx) => {
          let it = { next: nx, '@@iterator': undefined, map: undefined }
          ${assign}
          it.map = (f) => mk((v) => { let r = it.next(v); if (r.done) return r; return { value: f(r.value), done: false } })
          return it
        }
        let dyn = (o, k) => o[k]
        let mkg = () => { let i = 0; return mk((v) => { i++; if (i <= 2) return { value: i, done: false }; return { value: undefined, done: true } }) }
        export let f = () => {
          let v = mkg().map((x) => x + 1)
          let u = v[Symbol.iterator]()
          return '' + (u === v) + '|' + (u != null && u.next != null)
        }`
    is(jz(src('it[Symbol.iterator] = () => it')).exports.f(), 'true|true')   // dot-canonical write
    is(jz(src("it['@@iterator'] = () => it")).exports.f(), 'true|true')
})

test('param narrowing: pointer-carrying i32 args are not integer evidence', () => {
    is(jz(`
        let dyn = (o, k) => o[k]
        let read = (w) => w['@@iterator'] != null && typeof w['@@iterator'] === 'function' ? w['@@iterator']() : 'missing'
        export let f = () => {
          let callCount = 0
          let obj = { [Symbol.iterator]() { callCount++; return 42 } }
          let r = read(obj)
          return '' + r + '|' + callCount
        }`, { jzify: true }).exports.f(), '42|1')
    // broken: identical read via the async runtime's __p_list (GetIterator).
    const code = `
        let st0 = '@pending'
        let done = (m) => { st0 = m }
        export let check = () => st0
        let callCount = 0
        let obj = { [Symbol.iterator]() { callCount++; return false } }
        let go = () => { Promise.any(obj).then(() => done('resolved'), (e) => done('cc=' + callCount)) }
        export let _run = () => { go(); return 1 }`
    const inst = jz(code, { jzify: true })
    inst.exports._run()
    let st = inst.exports.check()
    for (let i = 0; i < 100 && st === '@pending'; i++) st = inst.exports.check()
    is(st, 'cc=1')

    const codeTry = code.replace('go(); return 1', 'go(); Promise.try(() => 0); return 1')
    const wat0 = compile(codeTry, { jzify: true, wat: true, optimize: 0 })
    ok(wat0.includes('(func $jz_async$__p_try'), '`Promise.try` reaches the std runtime helper at O0')
    ok(!wat0.includes('local.get $__it_drain'), 'no free-name drain reference at O0')
    const watS = compile(code, { jzify: true, wat: true })
    ok(!watS.includes('local.get $__it_drain'), 'no free-name drain reference survives at the default tier (inline/treeshake of the DEFINED helper is fine)')
})

test('pointer-ABI params: body-reassigned params stay boxed (reassigned-param kind bug)', () => {
    const src = `
        let mk = () => ({ next: () => ({ value: 7, done: true }) })
        let drain = (v) => {
          if (typeof v === 'object' && v['@@iterator'] != null) v = v['@@iterator']()
          if (typeof v !== 'object' || v.next == null) return 'no-next'
          return v.next().value
        }
        export let f = () => {
          let o = { [Symbol.iterator]() { return mk() } }
          return drain(o)
        }`
    is(jz(src, { jzify: true }).exports.f(), 7)
    // typed-array leg: reassigned typed param keeps the boxed lane too
    const src2 = `
        let scale = (a) => { if (a.length === 0) a = new Float64Array(1); return a[0] * 2 }
        export let f = () => { let t = new Float64Array([21]); return scale(t) }`
    for (const optimize of levels(false, true)) is(jz(src2, { optimize }).exports.f(), 42)
})

// What the grammar refuses, each beside a neighbour it takes (the whole of it, asked of another parser: test/grammar-population.js)

test('using declaration: a var of the name in its scope', () => {
    rejects(`export let f = () => { { using x = null; var x; return x } }`, 'duplicate declaration')
    is(jz('export let f = () => { using x = null; return 1 }').exports.f(), 1)
    is(jz('export let f = () => { using x = null, y = null; return 1 }').exports.f(), 1)
})

test('for-of: unparenthesized comma expression as the iterated source', () => {
    // for-of's source is an AssignmentExpression (no bare `,`); for-in's is a
    // full Expression, where a top-level comma is legal — the two must not
    // share one check.
    rejects('export let f = () => { for (const x of [1], [2]) return x }', 'comma expression')
    rejects('export let f = () => { let x; for (x of [1], [2]) return x }', 'comma expression')
    rejects('export let f = () => { for (var x of [1], [2]) return x }', 'comma expression')
    is(jz('export let f = () => { let s = 0; for (const x of ([1,2], [3,4])) s += x; return s }').exports.f(), 7)
    is(jz('export let f = () => { let s = 0; for (const x of [3,4]) s += x; for (const y in {a:1,b:2}) s += 1; return s }').exports.f(), 9)
})

// A for head's own `in` and `of` bind below every other operator (14.7.5: the source of a for-in is an Expression, of a
// for-of an AssignmentExpression), a relation's `in` where it always did; a case's selector is an Expression (14.12), its
// commas in it; and any code unit but a backslash, a backtick or a `$` ahead of a brace is a template's text (12.9.6).
test('for heads, case selectors and templates: the grammar\'s whole operand', () => {
    const src = `
      export let chosen = () => { const o = { a: { b: 1 } }; let s = ''; for (const k in 'a' in o ? o.a : o) s += k; return s }
      export let related = () => { const o = { a: 1 }, p = [o]; let n = 0, k; for (k in 0 in p) n++; return n }
      export let sequence = () => { const o = { a: 1 }; let s = ''; for (const k in o, { z: 1 }) s += k; return s }
      export let within = () => { const k = {}, a = 'a', b = { a: 0 }; for (k[a in b] in { q: 1 }); return Object.keys(k).join() }
      export let named = () => { let n = 0; for (let of = 1; of < 3; of++) n += of; for (const of of [4, 5]) n += of; return n }
      export let selected = (x) => { switch (x) { case 1, 2: return 'last'; case 1: return 'one'; default: return 'none' } }
      export let nul = () => \`a\0b\`.length`
    const want = oracle(src)
    for (const optimize of levels(false, true, 'speed')) {
        const got = jz(src, { optimize }).exports
        for (const name of ['chosen', 'related', 'sequence', 'within', 'named', 'nul']) is(got[name](), want[name](), `${name} at ${optimize}`)
        for (const x of [1, 2, 3]) is(got.selected(x), want.selected(x), `selected(${x}) at ${optimize}`)
    }
    for (const head of ['var x in y;', 'let x in y;', 'if (y) var x in y;', 'for (;;) var x in y;']) rejects(`export let f = (y) => { ${head} return 1 }`, 'Expected ;')
    rejects('export let f = (y) => { for (using x = null of y) return 1 }', 'one uninitialized binding')
})

test("a declaration is no loop's or arm's body", () => {
    // (14.5: `let [` begins no expression statement, whatever line the bracket stands on)
    rejects('export let f = () => { if (true) let\n[x] = 0; return 1 }', 'block in statement position')
    rejects('export let f = () => { while (false) let\n[x] = 0; return 1 }', 'block in statement position')
    rejects('let g = () => { do\n  let\n  [x] = 0\nwhile (false) }', 'block in statement position')
    rejects('export let f = () => { for (;false;) let\n[x] = 0; return 1 }', 'block in statement position')
    rejects('export let f = () => { if (true) const x = 1; return 1 }', 'block in statement position')
    rejects('export let f = () => { if (true) class C {}; return 1 }', 'block in statement position')
    is(jz('export let f = () => { if (true) { let x = 1; return x } return 0 }').exports.f(), 1)
    is(JSON.stringify(parse('if (a) let\nx = 1')), '[";",["if","a","let"],["=","x",[null,1]]]', 'sloppy code: the name `let`, and a statement')
})

test('what stands between the braces of an object literal', () => {
    rejects('export let f = () => { let o = {[0]}; return 1 }', "':' expected")
    rejects('export let f = () => { let x = 1; for (x in {y;}) return x; return 0 }', "'}' expected")
    is(jz("import { a as b } from './m.js'\nexport let f = () => b", {
      modules: { './m.js': 'export let a = 42' } }).exports.f(), 42)
    is(jz('export let f = () => { let x = 5; return { x, y: 2 }.x + { x, y: 2 }.y }').exports.f(), 7)
})

test("a pattern's computed member target holds an expression", () => {
    rejects("'use strict'; export let f = () => { let x = {}; [x[yield]] = [1]; return 1 }", 'strict code has no name of it')
    rejects("'use strict'; export let f = () => { let x = {}; for ([x[yield]] in [[]]) return 1; return 0 }", 'strict code has no name of it')
    is(jz('export let f = () => { let s = new Float64Array(4); [s[1]] = [4]; return s[1] }').exports.f(), 4)
    is(jz('export let f = () => { let a, b; [a, b] = [1, 2]; return a * 10 + b }').exports.f(), 12)
    ok(Array.isArray(parse("'use strict'; function* g() { let x = {}; [x[yield]] = [1] }")), 'a generator yields there')
})

test('a statement that begins with `function` is a declaration, and has a name', () => {
    rejects('function(){}();', 'a name expected')
    rejects('function(){}.call();', 'a name expected')
    // (`export default function () {}` is a declaration: the `()` after it is the next statement, an empty one)
    rejects('export default function() {}();', 'parentheses')
    rejects('export default function* () {}();', 'parentheses')
    is(jz('export let f = () => (function(){ return 5 })()').exports.f(), 5)
    is(JSON.stringify(parse('function fn() {}[];')), '[";",["function","fn",null,null],["[]",null]]', 'and what follows it is another statement')
})

test("a class member's star belongs to the name behind it", () => {
    rejects('class C {\n  * constructor() {}\n}', 'class constructor cannot be')
    rejects('class C {\n  static * prototype() {}\n}', "cannot be named 'prototype'")
    ok(compile('class C {\n  *m() {}\n}') instanceof Uint8Array)
    ok(compile('class C {\n  static *m() {}\n}') instanceof Uint8Array)
})

test('arrow function: no line terminator between ArrowParameters and =>', () => {
    rejects('var af = x\n=> x;', 'arrow function')
    rejects('var af = ()\n=> {};', 'arrow function')
    rejects('var af = (x, y)\n=> x + y;', 'arrow function')
    is(jz('export let f = (x) => x + 1').exports.f(1), 2)
    is(jz('export let f = () =>\n  1 + 1').exports.f(), 2)
    is(jz('export let f = (\n  x,\n  y\n) => x + y').exports.f(1, 2), 3)
})

test("a generator expression's name stands in it, a declaration's around it", () => {
    rejects('var g = function* yield() {};', 'identifier reference')
    rejects('function* outer() { function* yield(){} }', 'identifier reference')
    ok(Array.isArray(parse('function* yield() { return 1 }')), 'sloppy code')
    ok(Array.isArray(parse('function outer() { function* yield(){ return 1 } return 1 }')), 'and a plain function there')
})

test('a reserved word spelled with an escape names nothing', () => {
    rejects('export let f = () => { f\\u{61}lse; return 1 }', 'escaped reserved word')
    rejects('export let f = () => { tru\\u{65}; return 1 }', 'escaped reserved word')
    rejects('export let f = () => { n\\u{75}ll; return 1 }', 'escaped reserved word')
    is(jz('export let f = () => { let x = 5; x; return x }').exports.f(), 5)
    is(jz('export let f = () => { let o = { f\\u{61}lse: 3 }; return o.fals\\u0065 }').exports.f(), 3, 'a property may be so spelled')
})

test('an unclosed comment, a separator beside a point, a line that ends in quotes', () => {
    rejects('export let f = () => 1;\n/*unterminated', 'unterminated block comment')
    rejects('export let f = () => 10._1', 'separator')
    rejects('export let f = () => 10._', 'separator')
    rejects('export let f = () => "\n"', 'line terminator')
    is(jz('export let f = () => { /* fine */ return 1 }').exports.f(), 1)
    is(jz('export let f = () => 10.5').exports.f(), 10.5)
    is(jz('export let f = () => { let o = { _private: 1 }; return o._private }').exports.f(), 1)
    is(jz('export let f = () => "a" + "b"').exports.f(), 'ab')
})

test('`yield` and `await` as names are no operators', () => {
    rejects('function f() {\n  let\n  yield 0\n}', 'Expected ;')
    rejects('function f() {\n  let\n  await 0\n}', 'Expected ;')
    ok(Array.isArray(parse('function f() { let yield; return 5 }')), 'sloppy code')
    ok(Array.isArray(parse('function f() { let await; return 6 }')), 'a script')
    rejects('export let f = () => { let await; return 6 }', 'the source is a module')
})

test('an argument, an element, what parentheses hold: expressions', () => {
    rejects('f(1,,2)', 'an expression expected')
    rejects('if (false) f(,1)', 'an expression expected')
    rejects('(debugger)', "reserved word 'debugger'")
    rejects('if (false) (debugger)', "reserved word 'debugger'")
    rejects('({};) * 1', "')' expected")
    rejects('{} * 1', 'an expression expected')
    rejects('{} = 1', 'an expression expected')
    rejects('() => {} = 1', 'Expected ;')
    rejects('let f = () => {} * 1', 'Expected ;')

    is(jz('export let f = () => { let g = (a) => a; return g(7,) }').exports.f(), 7)
    is(jz('export let f = () => [1,,3].length').exports.f(), 3)
    is(jz('debugger; export let f = () => 1').exports.f(), 1)
    is(jz('export let f = () => ({ a: 4 }).a').exports.f(), 4)
    ok(Array.isArray(parse('({} = o)')), 'a parenthesized object assignment remains syntactically valid')
    ok(Array.isArray(parse('{} + 1')), 'a block may be followed by a unary-plus sibling without a semicolon')
    ok(Array.isArray(parse('{}\n[1]')), 'a block may be followed by an array-expression sibling across ASI')
    ok(Array.isArray(parse('for (let i = 0; i < 1; i++) { ; }')), 'semicolons remain valid in control parens and blocks')
})

test("a for's head: three clauses and two semicolons, or a target and what it walks", () => {
    // (a line's end stands for neither semicolon)
    rejects('for () {}', 'an expression expected')
    rejects('for (false\n;\n) {}', 'an expression expected')
    rejects('for (false\nfalse\nfalse) {}', 'semicolons')
    rejects('export let f = () => { for (let x = 3 in {}) {} }', 'uninitialized binding')
    rejects('export let f = () => { for (let x, y = 4 in {}) {} }', 'uninitialized binding')
    rejects("'use strict'; let o = {}; for (let in o) {}", 'strict mode')
    rejects('for (true ? 0 : 0 in {}; false; ) ;', 'invalid assignment target')
    rejects('export let f = () => { for (let i = 0; i < 1; { i++; }) {} }', "'}' expected")
    rejects('for ({ let i = 0; } i < 1; i++) {}', "'}' expected")

    is(jz('export let f = () => { let n = 0; for (let i = 0; i < 4; i++) n += i; return n }').exports.f(), 6)
    is(jz('export let f = () => { let n = 0; for (;;) { n++; break } return n }').exports.f(), 1)
    ok(Array.isArray(parse('var o = { a: 1 }; for (let in o) { }')), "sloppy code's name `let`")
    is(jz('export let f = () => { let n = 0; for (const x of [2,3]) n += x; return n }').exports.f(), 5)
    ok(Array.isArray(parse("for (let seen = ('x' in {x:1}); !seen; ) {}")),
      'parenthesized in remains a valid classic-for initializer')
    ok(Array.isArray(parse('for (let of = 0; of < 1; of++) {}')),
      "the contextual word 'of' remains a valid classic-for binding")
    ok(Array.isArray(parse('for (let of of [1]) {}')),
      "a binding named 'of' is distinct from the following for-of keyword")
    ok(Array.isArray(parse("'use strict'; let x, o = {}; for (x in o) {}")),
      'strict for-in remains valid with an ordinary assignment target')
})

test('where a line may end, by every line terminator', () => {
    rejects('export let f = () => { let x = 0; if (false) { x\n++ } return x }', 'without an operand')
    rejects('let x = 0; x\n--', 'without an operand')
    rejects('let x = 0; x /*\n*/ ++;', 'without an operand')
    rejects('do {};\nwhile (false)', '`while` expected')
    rejects('//\rthis text is not one expression', 'this')

    is(jz('export let f = () => { let x = 0; x++; return x }').exports.f(), 1)
    is(jz('export let f = () => { let x = 0; do { x++ } while (x < 1); return x }').exports.f(), 1)
    is(jz('// lone CR ends this comment\rexport let f = () => 7').exports.f(), 7)
    is(jz('export let f = () => "a\\\rb"').exports.f(), 'ab')
    ok(Array.isArray(parse('let x = 0, y = 0; x\n++y;')),
      'a newline before ++ remains valid when the prefix-update fallback has an operand')
    ok(Array.isArray(parse('do { { } }\nwhile (false)')),
      'a do block is followed directly by while, including nested sibling blocks')
})

// Two statements on one line need `;` between them unless the first ended in a
// block of its own (§12.10).
test('statements on one line need a separator', () => {
    for (const src of [
        'export let a = () => {}export let b = 2',
        'export let a = () => { f(1) } export let b = 2',
        'let o = { a: 1 } let b = 2',
        'let f = function () {} f()',
        'let C = class {} let d = 1',
        'x = () => {} y = 2',
        'export default {} export let b = 2',
        'if (c) x = () => {} y = 2',
        'if (c) {} else x = {} y = 2',
        'L: x = {} y = 2',
        'let a = 1\nlet b = 2 3',
        'x = 1\ny = z y = 2',
        'debugger (z)',
        'switch (c) { case 1: a() b() }',
        'do x = {} while (c)',
        'function F() { throw {} y = 2 }',
    ]) rejects(src)
    for (const src of [
        'export let a = () => {}\nexport let b = 2',
        'export let a = () => {}; export let b = 2',
        'if (c) { x = () => {} } y = 2',
        'if (c) {} else {} y = 2',
        'function g() {} g()',
        'class C {} let d = 1',
        '{ } y = 2',
        'L: { } y = 2',
        'try {} catch {} y = 2',
        'switch (c) {} y = 2',
        'for (;;) { break } y = 2',
        'export function k() {} export let v = 1',
        'export default class {} y = 2',
        'switch (c) { case 1: if (x) {} y() }',
        'class K { *g() {} static *h() {} get x() {} set x(v) {} m() {} }',
        'x = () => {} /* a comment\n with a line break */ y = 2',
    ]) ok(Array.isArray(parse(src)), `valid: ${JSON.stringify(src)}`)
})

// A postfix `++` takes no line break before it: `x`, a line break, `++y` is
// `x; ++y`, and a statement that ends in `}` is followed by a prefix `++`.
test('an update after a line break or a block is a prefix one', () => {
    is(jz('export let f = () => {\n  let x = 1, y = 1\n  x\n  ++y\n  return x * 10 + y\n}').exports.f(), 12)
    is(jz('export let f = () => {\n  let x = 1, y = 1\n  x\n  --y\n  return x * 10 + y\n}').exports.f(), 10)
    is(jz('export let f = (c) => {\n  let n = 0\n  if (c) {} ++n\n  switch (c) {} ++n\n  return n\n}').exports.f(1), 2)
    is(jz('export let f = () => { let x = 1; x++; return x }').exports.f(), 2)
})

// A declaration is a statement of its own and ends at its body: what follows it, on its line or a
// later one, is the next statement. `function f() {}`, a blank line, `(function (x) { … })('outer')`
// read as one expression, a call of `f` with the second function, which never ran: a script's
// declaration followed by the function it calls where it is written. So after a class, an async
// function, an export, a case's declaration; and a statement that ended (`if (c) { … }`) took the sign
// on the next line as its own (`(if …) - y`).
test('a declaration ends at its body, and a statement that ended takes no sign', () => {
    const tree = (src) => JSON.stringify(parse(src), (k, v) => v === undefined ? null : v)
    for (const [src, want] of [
        ['function f() {}\n(g)(1)', '[";",["function","f",null,null],["()",["()","g"],[null,1]]]'],
        ['function f() {} (1)', '[";",["function","f",null,null],["()",[null,1]]]'],
        ['function f() {}\n[1].map(g)', '[";",["function","f",null,null],["()",[".",["[]",[null,1]],"map"],"g"]]'],
        ['function* f() {}\n(1)', '[";",["function*","f",null,null],["()",[null,1]]]'],
        ['async function f() {}\n(1)', '[";",["async",["function","f",null,null]],["()",[null,1]]]'],
        ['class A {}\n(1)', '[";",["class","A",null,null],["()",[null,1]]]'],
        ['export function f() {}\n(1)', '[";",["export",["function","f",null,null]],["()",[null,1]]]'],
        ['export default function () {}\n(1)', '[";",["export",["default",["function","",null,null]]],["()",[null,1]]]'],
        ['export default async function f() {}\n(1)', '[";",["export",["default",["async",["function","f",null,null]]]],["()",[null,1]]]'],
        ['export default class {}\n(1)', '[";",["export",["default",["class",null,null,null]]],["()",[null,1]]]'],
        ['switch (x) { case 0: function f() {}\n(1) }', '["switch","x",["case",[null,0],[";",["function","f",null,null],["()",[null,1]]]]]'],
        ['function f() {}\n-1', '[";",["function","f",null,null],["-",[null,1]]]'],
        ['function f() {}\n/a/.test(x)', '[";",["function","f",null,null],["()",[".",["//","a"],"test"],"x"]]'],
        ['if (x) {}\n-y', '[";",["if","x",null],["-","y"]]'],
        ['while (x) {}\n+1', '[";",["while","x",null],["+",[null,1]]]'],
        ['if (x) {}\n/a/.test(y)', '[";",["if","x",null],["()",[".",["//","a"],"test"],"y"]]'],
        ['label: for (;;) {}\n(1)', '[";",[":","label",["for",[";",null,null,null],null]],["()",[null,1]]]'],
        // an expression goes on as it did: after `=`, a unary, `return`, in an argument, an element, a property, a template
        ['(function f() {}(1))', '["()",["()",["function","f",null,null],[null,1]]]'],
        ['x = function f() {}\n(1)', '["=","x",["()",["function","f",null,null],[null,1]]]'],
        ['!function f() {}(1)', '["!",["()",["function","f",null,null],[null,1]]]'],
        ['function k() { return function () {}\n(1) }', '["function","k",null,["return",["()",["function","",null,null],[null,1]]]]'],
        ['g(function f() {}(1))', '["()","g",["()",["function","f",null,null],[null,1]]]'],
        ['[function f() {}(1)]', '["[]",["()",["function","f",null,null],[null,1]]]'],
        ['let o = { a: function () {}(1) }', '["let",["=","o",["{}",[":","a",["()",["function","",null,null],[null,1]]]]]]'],
        ['let o = { async: function () {}() }', '["let",["=","o",["{}",[":","async",["()",["function","",null,null],null]]]]]'],
        ['let t = `${function f() { return 1 }()}`', '["let",["=","t",["`",[null,""],["()",["function","f",null,["return",[null,1]]],null],[null,""]]]]'],
        ['export const e = function () {}\n(1)', '["export",["const",["=","e",["()",["function","",null,null],[null,1]]]]]'],
        ['let c = class {}\n(1)', '["let",["=","c",["()",["class",null,null,null],[null,1]]]]'],
        ['let v = async function () {}\n(1)', '["let",["=","v",["()",["async",["function","",null,null]],[null,1]]]]'],
        ['for (let k in o) {}', '["for",["in",["let","k"],"o"],null]'],
    ]) is(tree(src), want, JSON.stringify(src))
    // what runs: the function written after a declaration is called, and the answer is the host's
    for (const src of [
        'let out = 0\nfunction f(a) { return a + 1 }\n\n(function (x) { out = x * 2 })(21)\nexport let run = () => out + f(1)',
        'let out = 0\nfunction f(a) { return a + 1 }\n[1, 2, 3].forEach((v) => { out += v })\nexport let run = () => out + f(1)',
        'let out = 0\nfunction f(a) { return a + 1 } (out = 5)\nexport let run = () => out + f(1)',
        'let out = 0\nclass A { m() { return 3 } }\n(function () { out = new A().m() + 1 })()\nexport let run = () => out',
        'let out = 0\nexport function f(a) { return a + 1 }\n(function (x) { out = x })(7)\nexport let run = () => out + f(1)',
        'export let run = () => { let out = 0\n function f(a) { return a + 1 }\n (function (x) { out = x })(7)\n return out + f(1) }',
        'export let run = () => { let k = 3\n if (k > 1) { k = 4 }\n -k\n return k }',
        'export let run = () => { let k = 3, n = 0\n while (n < 2) { n++ }\n +k\n return k + n }',
    ]) is(jz(src, { jzify: true }).exports.run(), oracle(src).run(), JSON.stringify(src))
    // nothing goes on from a declaration, and parentheses hold an expression
    rejects('function f() {}.call()')
    rejects('function f() {} * 2')
    rejects('class A {} instanceof Object')
    rejects('function f() {}();', 'parentheses')
    rejects('let x = 1; x = ()', 'parentheses')
    rejects('let f = (a) => a; f(())', 'parentheses')
    rejects('function* g() { let x = yield() }', 'parentheses')
    // (outside a generator `yield()` calls a function so named, in sloppy code alone: jz compiles no such name)
    rejects('let x = yield()', '`yield` not supported')
    ok(Array.isArray(parse('let f = () => 1, g = async () => 2')), 'an arrow\'s empty parameter list')
})

test('an empty statement, a tagged template and a label end where they are written', () => {
    is(jz('export let f = () => {\n  ;\n  return 1\n}').exports.f(), 1)
    is(jz('export let f = () => {\n  ;;\n  return 2\n}').exports.f(), 2)
    is(jz('let n = 0\nfunction t() { n++; return n }\n\nt``;\nexport let f = () => n').exports.f(), 1)
    is(JSON.stringify(parse('L: var y = 2')), '[":","L",["var",["=","y",[null,2]]]]')
    is(JSON.stringify(parse('L: debugger')), '[":","L",["debugger"]]')
    ok(Array.isArray(parse('let o = { var: 1, return: 2, x: c ? d : e }')), 'a keyword-named property is no label')
})

test('two strings side by side are two statements', () => {
    rejects("0;\nvar s = '''';", 'Expected ;')
    rejects('0;\nvar s = """";', 'Expected ;')
    rejects("if (false) { let s = ''/*same line*/''; }")

    is(jz("export let f = () => ''").exports.f(), '')
    is(jz("export let f = () => 'a' + 'b'").exports.f(), 'ab')
    is(jz("export let f = () => ['a', 'b'].join('')").exports.f(), 'ab')
    ok(Array.isArray(parse("'a'\n'b'")), 'a LineTerminator can ASI-split sibling string ExpressionStatements')
    ok(Array.isArray(parse("{ 'a'; } { 'b'; }")), 'sibling block scopes keep independent string statements')
})

test('`async` and what it makes async stand on one line', () => {
    rejects('async\n(x) => x', 'arrow parameters')
    rejects('if (false) { let f = async /*\n*/ () => 1 }', 'arrow parameters')
    rejects('\\u0061sync () => {}', 'arrow parameters')
    rejects('({ async\nmethod() {} })', "'}' expected")

    ok(compile('export let f = async (x) => x + 1') instanceof Uint8Array,
      'same-line async arrow parameters still compile')
    ok(compile('export let f = async /* no newline */ (x) => x') instanceof Uint8Array,
      'a same-line comment does not violate the async boundary')
    ok(Array.isArray(parse('({ async method() {} })')), 'same-line async object methods remain syntactically valid')
    ok(Array.isArray(parse('class C { async\nmethod() {} }')),
      'a class field named async may ASI-split from an ordinary method')
    ok(Array.isArray(parse('{}() => 1')),
      'a leading block and following zero-param arrow remain separate valid statements')
})

test("a class member's modifiers, and where a field ends", () => {
    rejects('class C {\n static async m() { var await; }\n}', 'await')
    rejects('class C {\n static async #m() { var \\u0061wait; }\n}', 'await')
    rejects('class C {\n static async prototype() {}\n}', 'prototype')
    rejects('class C {\n field method() {}\n}', 'same line')
    rejects('class C {\n field = 1 /* no ASI */ method() {}\n}', 'same line')
    rejects('class C {\n x y\n}', 'same line')
    rejects('class C {\n #x #y\n}', 'same line')
    rejects('class C {\n \\u0061sync method() {}\n}', 'same line')
    rejects('class C {\n st\\u0061tic method() {}\n}', 'same line')

    ok(Array.isArray(parse('class C {\n field\n method() {}\n}')),
      'a LineTerminator separates a field from a method')
    ok(Array.isArray(parse('class C {\n field = 1; method() {}\n}')),
      'an explicit semicolon separates an initialized field')
    ok(Array.isArray(parse('class C {\n x\n #y\n}')),
      'bare public/private fields ASI-split across lines')
    ok(Array.isArray(parse('class C {\n static async m() { var x; }\n}')),
      'a real static async method with a legal body remains valid')
    ok(Array.isArray(parse('class C {\n static async\n prototype() {}\n}')),
      'a newline after async makes it a static field plus ordinary method')
    ok(Array.isArray(parse('class C {\n *g() {} static *h() {} get x() {} set x(v) {}\n}')),
      'generator/static/accessor method prefixes retain their own boundaries')
    ok(Array.isArray(parse('class A { x } class B { y }')),
      'sibling class scopes do not share field-boundary state')
})

test("a comma behind a rest, in a pattern and in a literal", () => {
    rejects('0, [...x,] = []', 'trailing comma')
    rejects('0, {...x,} = {}', 'trailing comma')
    rejects('for ([...x,] in [[]]) ;', 'trailing comma')
    rejects('for ([...x,] of [[]]) ;', 'trailing comma')
    rejects('export let f = () => { if (false) { 0, [...x,] = [] } return 1 }', 'trailing comma')

    ok(Array.isArray(parse('0, [...x] = []')), 'assignment rest without a trailing comma remains valid')
    ok(Array.isArray(parse('for ([...x] of [[]]) ;')), 'for-of assignment rest without the comma remains valid')
    ok(Array.isArray(parse('let a = [...x,]')), 'array-literal spread still permits a trailing comma')
    ok(Array.isArray(parse('let o = {...x,}')), 'object-literal spread still permits a trailing comma')
    ok(Array.isArray(parse('{ 0, [...x] = []; } { let y = [...x,]; }')),
      'sibling block scopes keep pattern and literal contexts independent')
})

test('an export ends as a statement does', () => {
    rejects('0;\nexport default null null;', 'Expected ;')
    rejects("0;\nexport * from 'x' null;", 'Expected ;')
    rejects("0;\nexport * as ns from 'x' null;", 'Expected ;')
    rejects("0;\nexport {} from 'x' null;", 'Expected ;')
    rejects('0;\nexport {} null;', 'Expected ;')

    ok(Array.isArray(parse('export default null; null;')), 'an explicit semicolon separates export-default expression')
    ok(Array.isArray(parse('export default null\nnull;')), 'a LineTerminator supplies export-default ASI')
    ok(Array.isArray(parse("export * from 'x'; null;")), 'export-from accepts an explicit boundary')
    ok(Array.isArray(parse('export {}\nnull;')), 'a named export accepts a newline boundary')
    ok(Array.isArray(parse('export default function() {} 0;')),
      'exported function declarations need no separator before a sibling statement')
    ok(Array.isArray(parse('export default class {} 0;')),
      'exported class declarations keep their declaration boundary')
})

test('a strict directive holds for the strings ahead of it', () => {
    rejects('function f() { "\\1"; "use strict"; }', 'legacy escape')
    rejects('(function() { "\\052"; "use strict"; });', 'legacy escape')
    rejects('function f() { "use strict"; "\\8"; }', 'legacy escape')
    rejects('function outer() { function inner() { "\\9"; "use strict"; } }', 'legacy escape')

    ok(Array.isArray(parse('function f() { "\\1"; }')), 'the same legacy escape remains legal in a sloppy function')
    ok(Array.isArray(parse('if (true) { "\\1"; "use strict"; }')),
      'a string in an ordinary block is not a directive')
    ok(Array.isArray(parse('function a() { "\\1"; } function b() { "ok"; "use strict"; }')),
      'a strict sibling does not retroactively make a sloppy sibling strict')
    ok(Array.isArray(parse('function f() { "plain"; "use strict"; }')),
      'an escape-free directive prologue remains valid')
})

test('explicit sourceType preserves Script and Module parse-goal early errors', () => {
    const rejectsGoal = (src, sourceType, match) => {
      let error
      try { compile(src, { sourceType }) } catch (e) { error = e }
      ok(error, `${sourceType} goal should reject: ${src}`)
      ok(error.message.includes(match), `error should mention '${match}': ${error && error.message}`)
    }

    rejectsGoal('export default null', 'script', 'sourceType: module')
    rejectsGoal('var f; function f() {}', 'module', 'duplicate declaration')
    rejectsGoal('var await;', 'module', 'await')
    rejectsGoal('class await {}', 'module', 'await')
    ok(compile('export let f = () => 1', { sourceType: 'jz' }) instanceof Uint8Array,
      'the default jz export-as-ABI goal remains available explicitly')
    ok(compile('let x = 1', { sourceType: 'script' }) instanceof Uint8Array,
      'ordinary Script source remains valid')
})

test('else boundaries distinguish ASI, empty statements, and IdentifierName properties', () => {
    for (const gap of ['\n', '\r', '\u2028', '\u2029', '\n/* comment */ '])
      rejects(`if (false)${gap}else {}`)
    rejects('if (false) x = 1 else x = -1', 'Expected ;')
    rejects('if (false) {}; else {}', "an 'else' stands right behind its 'if'")

    ok(Array.isArray(parse('if (false) x = 1; else x = -1')), 'an explicit terminator before else remains valid')
    ok(Array.isArray(parse('if (false) x = 1\nelse x = -1')), 'a LineTerminator may supply ASI')
    ok(Array.isArray(parse('if (false) {} else {}')), 'a block consequent needs no semicolon')
    for (const body of [';', '(1)', '"text"', '/x/'])
      ok(Array.isArray(parse(`if (false) ${body}\nelse {}`)), `explicit consequent ${body} remains valid`)
    ok(Array.isArray(parse('if (x) if (y) a(); else b();')), 'dangling else still binds to the nearest if')
    ok(Array.isArray(parse('let o = { else: 1, else() {} }; o.else')), '`else` remains an IdentifierName in properties')
    ok(Array.isArray(parse('class C { get else() { return 1 } set else(v) {} }')),
      '`else` remains an IdentifierName in class methods')
})

test('a one-statement block is a block: a declaration alone in its braces', () => {
    is(jz('export let f = (x) => { if (x) { const t = x * 2; return t } return 0 }').exports.f(3), 6)
    is(jz('export let f = (x) => { let n = 0; while (x > 0) { const d = 1; x -= d; n++ } return n }').exports.f(3), 3)
    is(jz('export let f = (x) => { let n = 0; do { const d = 1; x -= d; n++ } while (x > 0)\n  const y = n * 10\n  return y }').exports.f(3), 30)
    is(jz('export let f = (x) => { l: { const t = x; if (t) break l } return x }').exports.f(4), 4)
    rejects('export let f = () => { if (true) const x = 1; return 1 }', 'block in statement position')
    rejects('export let f = () => { while (false) let\n[x] = 0; return 1 }', 'block in statement position')
})


test('ASI: calls and element accesses continue expressions across line terminators', () => {
    const bodies = [
        ['let a = inc GAP (3); return a', 4],
        ['let a; if (true) a = inc GAP (3); return a', 4],
        ['const a = [7,9] GAP [1]; return a', 9],
        ['let a = 0; a = inc GAP (3); return a', 4],
        ['const pick = (a,b) => b; const n = pick(0, inc GAP (3)); return n', 4],
        ['let a GAP (1); return typeof a', 'undefined'],
        ['let a,b GAP [1]; return typeof b', 'undefined'],
        ['const tag = x => x[0]; return tag GAP `text`', 'text'],
        ['const g = function(){return 3} GAP `text`; return g', 3],
        ['const g = ()=>{} GAP (1); return typeof g', 'function'],
        ['const g = ()=>{} GAP `text`; return typeof g', 'function'],
        ['return (function(){return 8} GAP `text`)', 8],
    ]
    for (const gap of ['\n', '\r', '\r\n', '\u2028', '\u2029', '/*\n*/']) {
        for (const [body, want] of bodies) {
            const src = `const inc = n => n + 1; export function f() { ${body.replace('GAP', gap)} }`
            for (const optimize of levels(0, 2, 3))
                is(jz(src, { optimize }).exports.f(), want, `${body}, ${JSON.stringify(gap)}, O${optimize}`)
        }
    }
    // Nested grouping and bare declarations must leave no parser state.
    for (const src of ['let a\n(1)', 'let a\n(1)', '', 'let b = [7,9]\n[1]', 'let a\n(1)'])
        is(JSON.stringify(parse(src)), JSON.stringify(src === '' ? [';'] : src.startsWith('let b')
            ? ['let', ['=', 'b', ['[]', ['[]', [',', [null, 7], [null, 9]]], [null, 1]]]]
            : [';', ['let', 'a'], ['()', [null, 1]]]), 'repeated parser entry preserves the parsed value')
    rejects('let a = (')
    is(JSON.stringify(parse('0')), JSON.stringify([null, 0]), 'smallest expression after a failed parse')
    is(parse(''), [';'], 'zero-work parse after an expression')
})

test('class method boundaries end before computed members, including without a line break', () => {
    for (const gap of ['', ' ', '\n', '\r', '\r\n', '\u2028', '\u2029', '/*\n*/']) {
        const src = `class C {
            constructor() { this.n = 7 }${gap}['read']() { return this.n }
            get doubled() { return this.n * 2 }${gap}['next']() { return this.doubled + 1 }
            set value(v) { this.n = v }${gap}['reset']() { this.value = 7 }
            static zero() { return 0 }${gap}['last']() { return C.zero() }
        }
        export function f() { const c = new C(); c.reset(); return c.read() * 100 + c.next() + c.last() }`
        for (const optimize of levels(0, 2, 3))
            is(jz(src, { optimize }).exports.f(), 715, `class separator ${JSON.stringify(gap)}, O${optimize}`)
    }
    rejects("const o = { read() {} ['next']() {} }")
    is(jz("export function f(){ const o = { read() { return 4 }, ['next']() { return 5 } }; return o.read() + o.next() }").exports.f(), 9,
        'object methods still use their comma grammar after a failed parse')
})

test('object property names reject member expressions and joined methods', () => {
    for (const members of ['a.b: 1', 'a[0]: 1', '-1: 1', 'm(){} ["n"](){}',
        'get x(){} ["n"](){}', 'set x(v){} ["n"](){}', '*g(){} ["n"](){}', 'async m(){} ["n"](){}']) {
        rejects(`const o = ({${members}})`)
        rejects(`class C extends ({${members}}).m {}`)
    }
    const src = `export function f() {
        const keys = ['x'], o = { [keys[0]]: 2, [keys[0] + 'y']() { return 3 },
            true: 7, null: 11, 1n: 13, NaN: 17 }, a = { get ['z']() { return 5 } }
        return o.x + o.xy() + a.z + o.true + o.null + o[1] + o.NaN
    }`
    for (const optimize of levels(0, 2, 3))
        is(jz(src, { optimize }).exports.f(), 58, 'computed expressions and literal property names remain valid')
    is(parse(''), [';'], 'empty parse after rejecting property names')
})

test('a name after `using` on its line is a binding, `.` takes a name and `[]` an expression', () => {
    for (const body of ['using x;', 'using x = null, y;', 'using x = null, {} = null;', 'using x = null, [y] = null;'])
        rejects(`let using = 1, x, y; {\n  ${body}\n}`, 'initialized identifier')
    rejects('let using = 1, x; while (false) using x;', 'block in statement position')
    rejects('let using = 1, x; if (true) using x; else 0', 'block in statement position')
    for (const member of ['a[] = 1', 'a?.[]']) rejects(`let a = {}; ${member}`, 'an expression expected')
    for (const member of ['a.""', 'a.1']) rejects(`let a = {}; ${member}`, 'a property name expected')

    for (const src of [
        'let using = 1, o = {}; using in o',
        'let using = 1, O = Object; using instanceof O',
        'let using = [1]; using[0] = 2',
        'let using = 1, x = 2; {\n  using\n  x;\n}',
        'let a = { b: [1] }; a.b[0] + a?.b + a["b"] + a?.["b"] + a.true + a.class',
        '{}[];\n{ length: 3 }[]',
        'let f = (src) => { for (using x of src) {} }',
    ]) ok(Array.isArray(parse(src)), `valid counterpart: ${src}`)
    is(jz('export let f = () => { using r = null, s = null; return 1 }').exports.f(), 1)
})

test('from, as and of are names outside their clauses: a line starting with one starts a statement', () => {
    for (const word of ['from', 'as', 'of']) {
        const src = `export let f = (${word}) => {\n  let a = 1\n  ${word}[0] = a\n  return ${word}[0]\n}`
        is(jz(src).exports.f([5]), 1, word)
        const cls = `class E {\n  constructor() { this.v = 2 }\n  ${word}(q) { return q + this.v }\n}\nexport let g = (q) => new E().${word}(q)`
        is(jz(cls).exports.g(3), 5, `a class method named ${word} after another member`)
    }
    is(parse('a\nfrom\nb'), [';', 'a', 'from', 'b'])
})

// A statement for a do-while's body ends at its own `;`, with the `while` behind it,
// and the test's `)` ends the do-while as a `}` would: what follows on the line is the
// next statement.
test('a do-while takes a statement body and ends at its test', () => {
    const cases = [
        ['export let f = (n) => { let i = 0; do i++; while (i < n); return i }', [0, 3], [1, 3]],
        ['export let f = (n) => { let i = 0; do { i++ } while (i < n) return i }', [0, 3], [1, 3]],
        ['export let f = (n) => { let i = 0, j = 0; do do j++; while (j < 2) while (++i < n) return i * 10 + j }', [0, 3], [12, 34]],
        ['export let f = (n) => { let i = 0; do ; while (++i < n) return i }', [0, 3], [1, 3]],
        ['export let f = (n) => { let i = 0; if (n) do i += 2; while (i < n) else i = 9; return i }', [0, 3], [9, 4]],
        ['export let f = (n) => { let i = 0; a: do { i++; if (i > 1) break a } while (i < n) i += 100; return i }', [0, 3], [101, 102]],
    ]
    for (const [src, args, want] of cases) for (const optimize of levels(0, 2))
        args.forEach((a, k) => is(jz(src, { optimize }).exports.f(a), want[k], `${src} for ${a} at ${optimize}`))
    is(parse('do x++; while (c)'), ['do', ['++', 'x', null], 'c'])
    is(parse('do { x } while (c) y'), [';', ['do', 'x', 'c'], 'y'])
})

// Forms of published packages that were refused, or read as another program and answered wrongly: 45 of 6,189 files read
// beside acorn. Each row is a function's body, run as sloppy code by jz and by Node.
const READ = {
    "a for's test on the next line": 'let i = 0; for (;\n i < 3; i++) ; return i',
    "a for's step on the next line": 'let i = 0; for (; i < 3;\n i++) ; return i',
    "a for's head a line a clause": 'let i, n = 0; for (i = 0;\n i < 3;\n i++\n) n += i; for (\n;\n;\n) { if (n++ > 9) break } return [i, n].join()',
    'a semicolon on a line of its own': 'let x = 1\n;\n{ x++;\n; }\n; if (x) { ;\n x++ }\nreturn x',
    'a block, then a parenthesis, a bracket or a regular expression': 'let n = 0; const f = () => { n++; return f }; {}\n(f)()\n{ n++ }\n[n++, n++]\n{}\n/1/g.test("1") && n++; return n',
    'a block, then an arrow on its line': 'let n = 0; { n = 1 } () => { n = 2 }\nreturn n',
    'a line ended by CR LF or CR in a template': 'const raw = (s) => s[0]; return JSON.stringify([`a\r\nb`, `c\rd`, `${1}\r\n`, raw`e\r\nf`])',
    'octal escapes and numbers': "return JSON.stringify(['\\033[0m', '\\3', '\\0', '\\08', '\\477', '\\8\\9', 077, 010 + 1, 08.5 + 1])",
    'a regular expression that begins with an equals sign': 'const x = 1; return [x && /=/.test("a=b"), x & /=/.test("="), [/=/.source].join()].join()',
    'a loop from a name `of`': 'const of = 2; for (let x = of; ; x++) if (x > 4) return x',
    'the name `async`, a function on the next line': 'var async = 3, n = 0; async;\nfunction g() { return 4 }\nn = async\nfunction h() { return 5 }\nreturn [n, g(), h()].join()',
    'an arrow that answers a function called': 'const f = () => function () { return 5 }(), g = () => class { static v = 6 }.v; return f() + g()',
    'a parameter named `undefined`': 'function f(a, undefined) { return [a === undefined, undefined].join() } const g = ({ undefined }) => ({ undefined }).undefined, h = (...NaN) => NaN.length, k = (Infinity = 3) => { const m = () => Infinity; return m() }; return [f(1, 1), f(1), g({ undefined: 7 }), h(1, 2), k(), k(4)].join("|")',
    'a parameter named `undefined` that nothing is given': '"use strict"; return (function (o, undefined) { return [o.a === undefined, o.b === undefined, typeof undefined].join() })({ a: 1 })',
    'a `var undefined`': 'var undefined; var x = (function () { var undefined = void 0, y = 3; return y })(); return [x, undefined === void 0].join()',
    'a comment that holds a quote ahead of a division': "let t = 8, x = 2; //'\nt++ / x; return t++ / x //'\n",
    'an else of no statement': 'let n = 0; if (n) n = 1\nelse;\nif (n === 0) n = 5; return n',
    'a member of a whole number': 'return [1..toString(), 0..toFixed(1), 2.0.toFixed(0), 1.5.toFixed(0), 08.5.toFixed(1)].join()',
    'a conditional before a fraction': 'const a = 1, b = 0; return [a?.5:1, b?.5:1, a ? .25 : 2].join()',
    'a line continued behind a line separator': "return ['\\\u2028'.length, '\\\u2029x'.length, 'a\u2028b'.length, '\\\r\nz'.length, '\\\rz'.length].join()",
    'a computed member behind a static block': 'const k = "m"; class A { static { this.n = 1 } [k]() { return 3 } static { this.n++ } static [k]() { return 4 } } return [new A().m(), A.m(), A.n].join()',
    "an update at a line's end": 'let x = 1, y = [5], n = 0; const f = (v) => { n += v }; x++\n;[7].forEach(f); x--\n;(f)(1); y[0]++\nx\n++n; return [x, y, n].join()',
    'a fraction on the next line': 'let a = 3; a\n.5; return a',
    'a yield of a name `of`': 'function* g(of) { yield of; yield\n of } return [...g(3)].join()',
    'a label before a function': 'L: function f() { return 3 } M: N: function g() { return 4 } return f() + g()',
    'string literals among the values of a tagged template': 'const t = (s, ...v) => s.join("|") + ":" + v.join("|"); return [t`a${"x"}b`, t`${"p"}${1}${"q"}`, t`${`r`}`, t``].join(" ")',
    'a for-in head with an initializer': 'const log = [], t = (v) => { log.push(v); return v }; for (var x = t(9) in t({ a: 1, b: 2 })) log.push(x); for (var y = 7 in {}) ; for (var z = 8 in null) ; return [log.length, x, y, z].join()',
    'a member named by a number': 'class A { get 0x10() { return 1 } 1n() { return 2 } static 1e3 = 3 } const o = { 0b11() { return 4 }, .5: 5, 1_0: 6 }; return [new A()[16], new A()[1](), A[1000], o[3](), o[0.5], o[10]].join()',
    'a property named by a BigInt': 'const { 1n: a, 0x10n: b, 999999999999999999999999n: c = 4 } = { "1": 1, 16n: 2 }; return [a, b, c, Object.keys({ 5n: 1 })].join()',
    'private names spelled with escapes': 'class A { #a = 1; #\\u{62} = 2; sum() { return this.#\\u0061 + this.#b } } return new A().sum()',
    'a pattern keyed by an expression with a list in it': 'const f = ({ [([...[1, 2], ]).length]: x }) => x; return f({ 2: 5 })',
    'a call that ends in a comma, then a block': 'let n = 0; const f = (...a) => { n += a.length }; f(...[1, 2], )\n{ n++ }\nreturn n',
}
test('programs of published packages answer as Node answers them', () => {
    for (const [name, body] of Object.entries(READ)) agreeScript(body, { optimize: false }, name)
})
test('module forms of published packages', () => {
    for (const [src, want] of [
        ['for (var e = 1; ;) break; export { e }', 1],
        ['var e; for (e = 0; e < 3; e++) ; export { e }', 3],
        ['export let e = 0\n;\nfor (;\n  e < 2;\n  e++\n) ;', 2],
        ['let { 1n: a } = { "1": 3 }; export { a as e }', 3],
    ]) is(jz(src).exports.e?.value ?? jz(src).exports.e, want, src)
    for (const src of ['import { if as x, default as y } from "m"', 'export * as class from "m"', 'export default /`/', 'var smoosh; function smoosh() {} import(x)',
        'function f() { return new/**/./**/target }', 'x = { __proto__() {}, async __proto__() {} }', '(x) ? yield : x', 'function f() { new .5 }',
        'class A { static { (function await() {}) } }'])
        ok(Array.isArray(parse(src)), src)
})

// Of two goals the default is the one the source shows: an import, an export, a top-level `await` or `using` make it a
// module, whose code is strict (ECMA-262 11.2.2), and what no strict code holds is refused in it, wherever it stands.
test('a source with an export is strict code', () => {
    const SLOPPY = ['x = 010', 'x = 08', 'x = "\\01"', 'x = "\\8"', 'with (o) x', 'delete x', 'function f(a, a) {}', 'var interface', 'let static', 'yield = 1', 'var let', 'eval = 2', 'arguments++',
        'for (var i = 1 in o) ;', 'L: function f() {}', 'x = (eval) => 1', 'await = 1', 'var await']
    for (const src of SLOPPY) {
        ok(Array.isArray(parse(src)), src)
        for (const whole of [`export {}\n${src}`, `${src}\nexport {}`, `${src}\nimport 'm'`, `${src}; import.meta`]) rejects(whole)
        rejects(src, undefined, { sourceType: 'module' })
    }
    for (const src of SLOPPY.slice(0, -2)) rejects(`'use strict'; ${src}`)
    for (const src of SLOPPY.slice(0, -2)) rejects(`${src}\nawait f()`)
    rejects('x = 010\nexport {}', 'the source is a module')
})

// What jz refuses of code an engine runs, and says so.
test('valid code refused by choice', () => {
    for (const [src, said] of [
        ['import a from "./a.json" with { type: "json" }', 'import attributes'],
        ['let undefined = 1', "'undefined' is a value's name"], ['var NaN = 3', "'NaN' is a value's name"], ['function f() { var NaN; return NaN }', "'NaN' is a value's name"], ['const f = () => { const Infinity = 1 }', "'Infinity' is a value's name"],
        ['function undefined() {}', "'undefined' is a value's name"], ['try {} catch (NaN) {}', "'NaN' is a value's name"], ['for (var undefined of []) ;', "'undefined' is a value's name"],
        ['function f(undefined) { var undefined = void 0 }', "'undefined' is a value's name"], ['undefined = 1', 'invalid assignment target'],
        ['if (x) function f() {}', 'function declaration requires a block'],
        ['<!-- x', "unexpected '<'"], ['f() = 1', 'invalid assignment target'],
    ]) rejects(src, said)
})

// The expression core (subscript/parse) is one object a process, the table of operators and the hooks on it: jz's stand
// there while it reads, and no longer. (Importing jz gave subscript's small dialects arrow functions and classes.)
test("subscript's own parsers read beside jz as they do without it, and jz beside them", () => {
    if (onKernel()) return
    const script = `
        const TEXTS = ['a + b * c', 'a => b', 'a ?? b', 'class A {}', 'a\\nb', '\`a\${b}\`', 'a // b', 'x?.[1]', 'for (;\\na;) b']
        const read = (parse) => TEXTS.map(text => { try { return JSON.stringify(parse(text)) } catch (e) { return e.message } })
        const order = process.argv[1], own = [], theirs = []
        const jz = async () => { own.push(read((await import('./src/parse.js')).parse)) }
        if (order === 'first') await jz()
        const { parse } = await import('subscript/parse')
        for (const dialect of ['subscript', 'justin', 'jessie']) {
            await import('subscript/feature/' + dialect)
            theirs.push(read(parse))
            if (order !== 'without') await jz()
            theirs.push(read(parse))
        }
        console.log(JSON.stringify({ own, theirs }))`
    const said = (order) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, order], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }))
    const { theirs } = said('without'), [first, last] = ['first', 'last'].map(said)
    is(first.theirs, theirs, 'jz imported ahead of them')
    is(last.theirs, theirs, 'jz imported behind them')
    for (const own of [...first.own, ...last.own]) is(own, first.own[0], "jz's trees")
    is(JSON.parse(first.own[0][8]), ['for', [';', null, 'a', null], 'b'], 'and they are right')
})
