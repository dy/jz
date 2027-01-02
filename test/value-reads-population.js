// A value is what it was made, whatever chose it, whatever holds it and whatever reads it: a truth value beside a number, one
// that may be missing, a text that may be. What takes a number converts it there (ES2024 7.1.4 ToNumber), and nothing ahead
// of it: `"" + (flag && 5)` is "false", `xs.indexOf(flag && 5)` finds the `false`, `const c = (b = flags[i])` is no 1.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// What a program may name, written ahead of it where it does.
const SHARED = {
  show: `const show = (v) => v === undefined ? 'U' : v === null ? 'N' : typeof v === 'object' ? 'O' + v[0] : typeof v + String(v)`,
  MIX: 'const MIX = [0, true, -1, false, 2.5, undefined, null, 1]', BITS: 'const BITS = [true, false]', NUMS: 'const NUMS = [0, 1, 2]', TEXTS: "const TEXTS = ['', 'b']",
  ASKED: 'const ASKED = new Map([[0, true], [1, false]])', WORDS: 'const WORDS = new Int32Array(4)', held: 'let held = null', over: 'const over = (c) => c > 5',
  mix: 'const mix = (c) => { if (c > 5) return true; return c }',
  any: "const any = (c) => c > 5 ? 'x' : c > 2 ? 4 : c > 1 ? true : null",
}
const OWN = [...Object.keys(SHARED), 'h', 'u', 'run', 'Kept', 'table']
const ARGS = [[7], [1], [6], [2], [3]]
const program = (name, text) => ({ name, args: ARGS, src: `${Object.entries(SHARED).filter(([k]) => new RegExp(`\\b${k}\\b`).test(text)).map(([, v]) => v).join('\n')}\n${text}` })
// The programs of a grid, one list a side, that meet every pair of two sides' entries, out of one in `thin` of its places
// (coprime to the sides' lengths).
const grid = (sides, thin, make) => {
  const places = []
  const fill = (row) => { if (row.length === sides.length) places.push({ sides: row }); else sides[row.length].forEach((_, i) => fill([...row, i])) }
  fill([])
  return everyPair(places.filter((_, i) => i % thin === 0)).map(({ sides: row }) => program(...make(...row.map((i, k) => sides[k][i]))))
}

// The ways of reading `@`: an expression, or a body that returns.
const READS = [
  'typeof @', '"" + @', '@ + "s"', '"a" + @ + "b" + c', 'any(c) + @', '`<${@}>`', 'String(@)', '(@ ?? "n").toString()', '@?.toString()', '[@, 1].join("-")', 'JSON.stringify([@])', '"ab".concat(@)', '"atrueb1c0d".split(@).join("|")',
  '@ === true', '@ === 1', '@ == 1', '@ == null', '@ === (c > 5)', 'Object.is(@, true)', '@ > 0', '@ < "b"', '"" <= @', '!@', '@ ? 7 : 8', '@ | 0', '~@', '-@', '@ + 1', '@ * 2', 'Number(@)', 'Math.max(@, 0)',
  'Number.isInteger(@)', 'isNaN(@)', '@ ?? 9', '@ || 9', '@ && 9', 'c > 2 && @', 'c > 90 ? 3 : @', '[true, 0, 1, false].indexOf(@)', '[1, 0].includes(@)', 'new Set([true, 1]).has(@)',
  'new Map([[true, 3], [1, 4]]).get(@)', '({ true: 3, 1: 4, false: 5, 0: 6 })[@]', '(held = @, held)', '(WORDS[0] = @, WORDS[0])', '[1].concat(@)[1]', '[1, 2].map(() => @)[1]',
  'const r = @; return show(r) + show(r === true)', 'let r = 0; r = @; return show(r)', 'const r = [@]; return show(r[0])', 'const r = { w: @ }; return show(r.w)', 'let s = "q"; s += @; return s',
  'const g = (x = @) => show(x); return g()', 'const g = (x, y) => show(x) + y; return g(@, 2)', 'const g = (...x) => show(x[0]); return g(@, 2)', 'const g = (x) => x + 1; return show(g(@))', 'const g = (x, y) => x * y; return show(g(3, @))',
  'const r = [3]; r.push(@); return show(r.pop())', 'const r = new Array(@); return r.length + show(r[0])', 'switch (@) { case true: return "T"; case 1: return "one"; case 0: return "nought" } return "d"',
  'let r = false; for (let i = 0; i < 2; i++) r = @; return show(r)', 'try { throw @ } catch (x) { return show(x) }',
]
const reading = (read, e) => { const text = read.replace('@', () => e); return read.includes('return ') ? text : `return show(${text})` }

// A choice of two values of any two kinds.
const VALUES = ['c > 5', '!(c & 1)', 'BITS[c & 3]', 'over(c)', 'MIX[c & 7]', 'c / 2 - 1', '(c | 0) - 1', 'NUMS[c]', 'c > 5 ? undefined : c > 2', 'c > 5 ? null : c > 2', 'c > 5 ? "" : "t" + c', 'o.w', 'o.m', 't', 'm', '9', 'true', 'false', 'undefined', '(z = c > 5)']
const CHOICES = [['and', (a, b) => `((${a}) && (${b}))`], ['or', (a, b) => `((${a}) || (${b}))`], ['or where missing', (a, b) => `((${a}) ?? (${b}))`], ['or, by a test,', (a, b) => `(c > 2 ? (${a}) : (${b}))`]]
const BESIDE = 'const t = c > 5, m = c > 5 ? true : c, o = { w: c > 5, m: c > 5 ? true : c }; let z = 0;'
const chosen = grid([VALUES, CHOICES, VALUES, READS], 7, (a, [op, choose], b, read) =>
  [`\`${read}\` of ${a} ${op} ${b}`, `export const f = (c) => { ${BESIDE} ${reading(read, choose(a, b))} }`])

// A value of one kind that may be missing, or of two, held in every way.
const LATE = ['BITS[c & 3]', '(c > 5 ? null : c > 2)', '(c > 5 ? undefined : c > 2)', '(c > 2)', 'NUMS[c & 7]', '(c > 5 ? null : c - 2)', 'TEXTS[c & 3]', '(c > 5 ? null : "t" + c)', 'MIX[c & 7]', 'ASKED.get(c & 3)', '(c > 5 && c)', '(c - 7 || c > 5)', '(NUMS[c] ?? c > 5)']
const HOLDERS = [
  ['itself', (v, body) => `export const f = (c) => { ${body(v)} }`], ['a name', (v, body) => `export const f = (c) => { const u = ${v}; ${body('u')} }`],
  ['a parameter', (v, body) => `const h = (u, c) => { ${body('u')} }\nexport const f = (c) => h(${v}, c)`], ['a parameter another call leaves out', (v, body) => `const h = (u, c) => { ${body('u')} }\nexport const f = (c) => show(h(${v}, c)) + show(h(undefined, c))`],
  ['a name written again', (v, body) => `export const f = (c) => { let u = ${v}; for (let i = 0; i < 2; i++) if (i === c) u = ${v}; ${body('u')} }`], ['a rest', (v, body) => `export const f = (c) => { const h = (...u) => { ${body('u[0]')} }; return h(${v}, 3) }`],
  ['a default', (v, body) => `const h = (c, u = ${v}) => { ${body('u')} }\nexport const f = (c) => h(c)`], ["a closure's default", (v, body) => `export const f = (c) => { const h = (u = ${v}) => { ${body('u')} }; return h() }`],
  ['a captured name', (v, body) => `export const f = (c) => { let u = ${v}; const h = () => { ${body('u')} }, run = () => { u = ${v} }; if (c > 2) run(); return h() }`], ['a name of the module', (v, body) => `let u\nexport const f = (c) => { u = ${v}; ${body('u')} }`],
  ['a result', (v, body) => `const h = (c) => { if (c > 50) return; return ${v} }\nexport const f = (c) => { ${body('h(c)')} }`], ['a field', (v, body) => `export const f = (c) => { const y = { u: ${v}, k: 1 }; ${body('y.u')} }`],
  ['an element', (v, body) => `export const f = (c) => { const y = [${v}]; ${body('y[0]')} }`], ['a walk', (v, body) => `export const f = (c) => { for (const u of [${v}]) { ${body('u')} } }`], ['a pattern', (v, body) => `const h = ({ u }, c) => { ${body('u')} }\nexport const f = (c) => h({ u: ${v} }, c)`],
  ['what a list gives back', (v, body) => `export const f = (c) => { const y = [${v}]; const u = y.pop(); ${body('u')} }`], ['an instance', (v, body) => `class Kept { constructor(c) { this.u = ${v} } }\nexport const f = (c) => { const y = new Kept(c); ${body('y.u')} }`],
  ["a callback's name", (v, body) => `export const f = (c) => [1, 2].map(() => { const u = ${v}; ${body('u')} })[1]`],
  ["a callback's name written again", (v, body) => `export const f = (c) => Array.from({ length: 2 }, (_, x) => { let u = 3; if (x) u = ${v}; ${body('u')} })[1]`],
  ["a callback's parameter", (v, body) => `export const f = (c) => [4, 5].map((u, x) => { if (x) u = ${v}; ${body('u')} })[1]`],
  ["an integer list's callback's parameter", (v, body) => `export const f = (c) => Array.from(new Int32Array([4, 5]), (u, x) => { if (x) u = ${v}; ${body('u')} })[1]`],
  ["a fold's accumulator", (v, body) => `export const f = (c) => [4, 5].reduce((u, x) => { if (x > 4) { u = ${v}; ${body('u')} } return u }, 0)`],
  ["a callback's answer", (v, body) => `export const f = (c) => { const y = [1, 2].map(() => { let u = ${v}; if (c > 90) u = 3; for (let i = 0; i < 2; i++) if (u * 2 > 90) u = 4; return u }); ${body('y[1]')} }`],
  ["a table's function", (v, body) => `const h = (u, c) => { ${body('u')} }\nconst table = [h, (u, c) => 'q']\nexport const f = (c) => table[c > 90 ? 1 : 0](${v}, c)`],
]
const kept = grid([LATE, HOLDERS, READS], 1, (v, [holder, hold], read) => [`\`${read}\` of ${v}, held by ${holder}`, hold(v, (e) => reading(read, e))])

// An assignment, its value read beside what its binding is read for, which settles the form the binding keeps.
const FIRST = ['0', 'undefined', 'null', 'false', 'c > 0', '"3"', 'c / 4']
const GIVEN = ['MIX[c & 7]', 'c > 5', '(c > 5 || c)', '(c > 5 && c)', 'mix(c)', 'c / 2', '(c > 5 ? undefined : c)', '(c > 5 ? null : c)', '(c > 5 ? "1" : c)', 'null', 'undefined', '1.5', 'NaN', 'true', '"7"', '4294967297', '-0', '(0 != 0)']
const BESIDES = [() => '', (b) => `z += ${b} & 3`, (b) => `z += ${b} * 2`, (b) => `z += String(${b}).length`, (b) => `z += ${b} ? 1 : 0`, (b) => `for (let i = 0; i < 2; i++) z += ${b} * 1`, (b) => `${b}++`, (b) => `z += WORDS[${b} & 3]`]
const BINDINGS = [
  ['a local', (first, body) => `export const f = (c) => { let z = 0, u = ${first}; ${body} }`], ['a parameter', (first, body) => `const h = (u, c) => { let z = 0; ${body} }\nexport const f = (c) => h(${first}, c)`],
  ['a name of the module', (first, body) => `let u = ${first.replace('c', '8')}\nexport const f = (c) => { let z = 0; ${body} }`], ['a captured name', (first, body) => `export const f = (c) => { let z = 0, u = ${first}; const run = (d) => { u = u * d }; if (c === 99) run(3); ${body} }`],
]
const given = grid([BINDINGS, FIRST, GIVEN, ['@', ...READS.filter((read) => !read.includes('return '))], BESIDES], 13, ([binding, bind], first, value, read, beside) =>
  [`\`${read}\` of \`u = ${value}\`, ${binding} that holds ${first}, beside \`${beside('u')}\``,
    bind(first, `const a = ${read.replace('@', () => `(u = ${value})`)}; ${beside('u')}; return show(a) + z`)])

const AT = { configs: [0, 2, 'speed'], own: OWN, chunk: 12 }
test(sampled('a choice of two values is the one it took, however it is read: as Node'), () => population('chosen values', chosen, AT))
test(sampled('a value that may be missing is itself wherever it is held: as Node'), () => population('held values', kept, AT))
test(sampled('an assignment is the value assigned, whatever its binding keeps: as Node'), () => population('assigned values', given, AT))
