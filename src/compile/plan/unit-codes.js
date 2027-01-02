/**
 * A unit of a string, compared as its code.
 *
 * `s[i]` of a string is the string of the one unit there, or undefined past its
 * ends: a value a scan makes each pass only to compare it with a literal
 * (`c >= '0' && c <= '9'`, `s[i] === '"'`), to test it, or to ask its code
 * (`c.charCodeAt(0)`). Two strings of one unit compare as their codes do, so the
 * scan reads the code, `s.charCodeAt(i)`, and compares Numbers: the unit's code,
 * NaN where `s[i]` is undefined (a comparison with NaN answers as the one with
 * undefined does), -1 for the empty string (below every unit, as '' is below
 * every string).
 *
 * The values: `s[i]` of a receiver the summary holds a present string, at an
 * index that is an integer (the one difference of the two reads: `s[1.5]` is
 * undefined, `s.charCodeAt(1.5)` the unit at 1; an index not known one is asked),
 * a literal of one unit or none, a conditional of such. The uses: a comparison
 * with another such value or with undefined, a test (`if (c)`, `!c`), the code of
 * the unit. A value read where it is made is written in place (`s[i] === ' '`); a
 * binding whose every value is such is held as its code, in the string's place
 * where nothing reads the string, and beside it where something does (`out += c`)
 * and its values can be read twice.
 *
 * Two values that may both be undefined are equal where both are, which NaN is
 * not: their equality asks that too.
 *
 * `for (const ch of s)` over a string walks its code points, which prepare
 * lowers to an array of them: here it is the walk of the string's units, a code
 * point's two read as one, and `ch` the string of the code point the walk holds,
 * a value of the kind above. Its code is the code point: equal where the strings
 * are, and above every unit below the surrogates as a pair is, so it is compared
 * for order with a literal below them and for equality with any.
 *
 * @module compile/plan/unit-codes
 */
import { ctx } from '../../ctx.js'
import { T, MUTATE_OPS, cloneNode, some, walkAst, callNode, isArgList, sequence } from '../../ast.js'
import { freshId } from '../../ir.js'
import { includeModule } from '../../autoload.js'
import { K, NUMBER, isNullable, tagOf } from '../../summary/kind.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { frameNode } from '../../function.js'
import { closureCensus } from '../loop-model.js'

// where a node stands: its value read, its truth alone, or neither
const VALUE = 0, TEST = 1, STMT = 2
// what a value's code may be: any, NaN among them, readable twice, a literal's
const CODE = 1, UNDEF = 2, TWICE = 4, LIT = 8, POINT = 16
const RELATIONAL = new Set(['<', '<=', '>', '>='])
const EQUALITY = new Set(['===', '!==', '==', '!='])
// the first node of a block's one statement (an object literal holds `:` pairs)
const BLOCK = new Set([';', 'if', 'while', 'for', 'let', 'const', '=', '{}', 'return', 'throw', 'break', 'continue', 'label', 'catch', 'finally'])
const BARE = ['bare'], BAD = ['bad']

const lit = (k) => [null, k]
const isLit = (e) => Array.isArray(e) && e[0] == null && e.length === 2
const intLit = (e) => isLit(e) && typeof e[1] === 'number' && Number.isInteger(e[1])
const unitLit = (e) => Array.isArray(e) && e[0] === 'str' && typeof e[1] === 'string' && e[1].length <= 1
const update = (e) => Array.isArray(e) && (e[0] === '++' || e[0] === '--') && e.length === 2 && typeof e[1] === 'string' ? e[1] : null
const FROM_POINT = 'String.fromCodePoint'
/** Whether `node` names `name`, property names aside. */
const names = (node, name) => typeof node === 'string' ? node === name
  : Array.isArray(node) && node[0] != null && node[0] !== 'str' &&
    (node[0] === '.' ? names(node[1], name) : node.some((c, i) => i > 0 && names(c, name)))

/** `for (const x of s)` over a string, as prepare lowers it (`let a = __iter_arr(s), i = 0; i < (a.length | 0); ++i`
 *  over `let x = a[i]`): the walk of the string's units, with no array of its code points made. A pass at the
 *  second unit of a pair is skipped: the code the walk holds, past one unit's, says the pass before read both.
 *  `codes` takes the name of each walk's code. */
const walkStrings = (body, isString, codes) => {
  let changed = false
  walkAst(body, { enter: (n) => {
    if (n[0] === '=>') return false
    if (n[0] !== 'for' || n.length !== 5) return
    const init = n[1], cond = n[2], step = n[3], inner = n[4]
    if (!Array.isArray(init) || init[0] !== 'let' || init.length !== 3 || !Array.isArray(inner) || inner[0] !== ';' || inner.length < 2) return
    const a = init[1], i = init[2]
    if (!Array.isArray(a) || a[0] !== '=' || typeof a[1] !== 'string' || !Array.isArray(a[2]) || a[2][0] !== '()' || a[2][1] !== '__iter_arr' || a[2].length !== 3) return
    if (!Array.isArray(i) || i[0] !== '=' || typeof i[1] !== 'string' || !intLit(i[2]) || i[2][1] !== 0) return
    const A = a[1], I = i[1], S = a[2][2], len = Array.isArray(cond) && cond[0] === '<' && cond[1] === I && Array.isArray(cond[2]) && cond[2][0] === '|' ? cond[2][1] : null
    if (!Array.isArray(len) || len[0] !== '.' || len[1] !== A || len[2] !== 'length' || update(step) !== I || step[0] !== '++' || !isString(S)) return
    const d = Array.isArray(inner[1]) && (inner[1][0] === 'let' || inner[1][0] === 'const') && inner[1].length === 2 ? inner[1][1] : inner[1]
    if (!Array.isArray(d) || d[0] !== '=' || d.length !== 3 || !Array.isArray(d[2]) || d[2][0] !== '[]' || d[2][1] !== A || d[2][2] !== I) return
    // (nothing else reads the array or its counter)
    if (names(d[1], A) || names(d[1], I)) return
    for (let k = 2; k < inner.length; k++) if (names(inner[k], A) || names(inner[k], I)) return
    const C = `${T}ucp${freshId(ctx)}`, L = `${T}ucl${freshId(ctx)}`, unit = (at) => callNode(['.', A, 'charCodeAt'], at)
    n[1] = ['let', ['=', A, S], ['=', C, lit(0)], ['=', L, lit(0)], i]
    n[2] = ['<', I, len]
    d[2] = callNode(FROM_POINT, C)
    inner.splice(1, 0,
      ['if', ['>', C, lit(0xFFFF)], [';', ['=', C, lit(0)], ['continue']]],
      ['=', C, unit(I)],
      ['if', ['===', ['&', C, lit(0xFC00)], lit(0xD800)], [';',
        ['=', L, unit(['+', I, lit(1)])],
        ['if', ['===', ['&', L, lit(0xFC00)], lit(0xDC00)], ['=', C, ['+', ['+', ['<<', ['&', C, lit(0x3FF)], lit(10)], ['&', L, lit(0x3FF)]], lit(0x10000)]]]]])
    codes.add(C)
    changed = true
  } })
  return changed
}

/** Every write of a frame's names, its closures' too: name → the declarators and nodes that write it
 *  (BARE for a declaration of no value, BAD for a write that is no plain one); and the names its body declares. */
const census = (frame, body) => {
  const sites = new Map(), declared = new Set()
  const add = (name, site) => { const l = sites.get(name); if (l) l.push(site); else sites.set(name, [site]) }
  const spoil = (t) => { if (typeof t === 'string') add(t, BAD); else if (Array.isArray(t)) for (let i = 1; i < t.length; i++) spoil(t[i]) }
  const walk = (n, own) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    const op = n[0]
    if (op === '=>') own = false
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (typeof d === 'string') { add(d, BARE); if (own) declared.add(d) }
        else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') { add(d[1], d); if (own) declared.add(d[1]); walk(d[2], own) }
        else { spoil(d); walk(d, own) }
      }
      return
    }
    if (op === 'for-in' || op === 'for-of') spoil(n[1])
    if (MUTATE_OPS.has(op)) {
      if (typeof n[1] === 'string') add(n[1], n)
      else if (Array.isArray(n[1]) && n[1][0] !== '.' && n[1][0] !== '[]') spoil(n[1])
    }
    for (let i = 1; i < n.length; i++) walk(n[i], own)
  }
  walk(frame, true)
  if (frame !== body) { declared.clear(); const only = census(body, body); for (const d of only.declared) declared.add(d) }
  return { sites, declared }
}

const unitCodesIn = (body, view, frame) => {
  const isString = (e) => { const k = view.kindOfExpr(e); return k != null && tagOf(k) === K.STRING && !isNullable(k) }
  const walkCodes = new Set(), walked = walkStrings(body, isString, walkCodes)
  const { sites, declared } = census(frame, body)
  const captured = closureCensus(frame).mentioned
  /** The string of the code point a walk holds. */
  const point = (e) => Array.isArray(e) && e[0] === '()' && e[1] === FROM_POINT && e.length === 3 && walkCodes.has(e[2])
  /** No write in `e` and no call but that: read twice, it is the same value twice. */
  const pure = (e) => !some(e, n => MUTATE_OPS.has(n[0]) || n[0] === '()' && !point(n))

  // The names that hold a finite integer at every read: every write a literal, another such name, a
  // string's length, one of those and a literal added, or a step by a literal (a sum of two names can
  // double its way past every Number).
  const ints = new Set()
  for (const name of declared) if (!sites.get(name).includes(BARE) && !sites.get(name).includes(BAD)) ints.add(name)
  const intAtom = (e) => typeof e === 'string' ? ints.has(e) : intLit(e) || update(e) != null && ints.has(e[1]) ||
    Array.isArray(e) && (e[0] === 'postfix' ? update(e[1]) != null && ints.has(e[1][1])
      : e[0] === '.' && e[2] === 'length' && e.length === 3 && typeof e[1] === 'string' && isString(e[1]))
  const intExpr = (e) => intAtom(e) || Array.isArray(e) && e.length === 3 &&
    (e[0] === '+' && (intAtom(e[1]) && intLit(e[2]) || intLit(e[1]) && intAtom(e[2])) || e[0] === '-' && intAtom(e[1]) && intLit(e[2]))
  const intWrite = (s) => s[0] === '=' ? intExpr(s[2]) : s[0] === '++' || s[0] === '--' || (s[0] === '+=' || s[0] === '-=') && intLit(s[2])
  for (let again = true; again;) {
    again = false
    for (const name of ints) if (!sites.get(name).every(intWrite)) { ints.delete(name); again = true }
  }

  // An index of a unit: 1 an integer, 2 a Number read twice and asked, 3 one held in a name to be asked; 0 none.
  const simple = (e) => typeof e === 'string' || Array.isArray(e) && (e[0] === '+' || e[0] === '-') && e.length === 3 && typeof e[1] === 'string' && intLit(e[2])
  const canHold = Array.isArray(body) && body[0] === '{}' && body.length === 2 && Array.isArray(body[1]) && body[1][0] === ';'
  // (asked ahead of the receiver's read: of a receiver that is a name)
  const unitIndex = (recv, e) => intExpr(e) ? 1 : typeof recv !== 'string' || view.kindOfExpr(e) !== NUMBER ? 0 : simple(e) ? 2 : canHold ? 3 : 0
  /** What a written value's code may be, 0 where it has none: a literal of one unit or none, a string's unit, a conditional of them. */
  const valueCode = (e) => {
    if (!Array.isArray(e)) return 0
    if (unitLit(e)) return CODE | TWICE | LIT
    if (point(e)) return CODE | TWICE | POINT
    if (e[0] === '[]' && e.length === 3) return isString(e[1]) && unitIndex(e[1], e[2]) ? CODE | UNDEF : 0
    if (e[0] === '?:' && e.length === 4) { const a = valueCode(e[2]), b = a && valueCode(e[3]); return b ? CODE | (a | b) & (UNDEF | POINT) : 0 }
    return 0
  }

  // The bindings held as codes: a name of the body no closure names, its every write a plain one of such a value.
  const cands = new Map()   // name → its code's name
  const undef = new Set()   // those that may hold undefined
  const points = new Set()  // those that may hold a code point's string
  const hollow = new Set()  // those that may hold no unit at all: undefined, or the empty string
  for (const name of declared) {
    if (captured.has(name)) continue
    let all = 0, none = false
    if (!sites.get(name).every(s => {
      if (s === BARE) return all |= UNDEF
      const v = s !== BAD && s[0] === '=' ? valueCode(s[2]) : 0
      if (v & UNDEF || !point(s[2]) && !(unitLit(s[2]) && s[2][1].length)) none = true
      return all |= v, v !== 0
    })) continue
    cands.set(name, null)
    if (all & UNDEF) undef.add(name)
    if (all & POINT) points.add(name)
    if (none || all & UNDEF) hollow.add(name)
  }
  const codes = new Map()   // a code's name → its binding
  const prime = (name) => {
    let c = cands.get(name)
    if (c == null) { cands.set(name, c = `${name}${T}u${freshId(ctx)}`); codes.set(c, name) }
    return c
  }
  // The bindings written once that hold a unit where the walk stands: a test around it proved the code
  // one (`if (c >= '0' && c <= '9')`), and nothing writes the binding again.
  const known = new Set()
  /** The bindings `cond`, written over codes, proves hold a unit where it answers `sense`: a code at or
   *  above a literal that is one, or equal to it (NaN and the empty string's -1 fail both). */
  const proves = (cond, sense, out) => {
    if (!Array.isArray(cond)) return out
    const op = cond[0]
    if (op === '!' && cond.length === 2) return proves(cond[1], !sense, out)
    if (cond.length !== 3) return out
    if (op === '&&' ? sense : op === '||' && !sense) { proves(cond[1], sense, out); return proves(cond[2], sense, out) }
    const unit = (c, k) => { const name = typeof c === 'string' ? codes.get(c) : undefined; if (name != null && intLit(k) && k[1] >= 0 && sites.get(name).length === 1 && !known.has(name)) out.push(name) }
    if (sense ? op === '===' || op === '==' : op === '!==' || op === '!=') { unit(cond[1], cond[2]); unit(cond[2], cond[1]) }
    else if (sense && (op === '>=' || op === '>')) unit(cond[1], cond[2])
    else if (sense && (op === '<=' || op === '<')) unit(cond[2], cond[1])
    return out
  }
  /** `f()` where the bindings of `names` are known to hold a unit. */
  const under = (names, f) => { for (const x of names) known.add(x); const r = f(); for (const x of names) known.delete(x); return r }

  const lean = ctx.transform.optimize?.leanRuntime === true
  let dry = true, changed = false, usesMath = false
  const read = new Map(), valued = new Set(), shadow = new Set(), temps = []
  const put = (n, i, v) => { if (!dry && n[i] !== v) n[i] = v }
  const temp = () => { const t = `${T}uc${freshId(ctx)}`; if (!dry) temps.push(['=', t, lit(0)]); return t }

  /** What the code of an operand may be: a written value's, a held binding's, a write of one. */
  const held = (name) => (undef.has(name) ? UNDEF : 0) | (points.has(name) ? POINT : 0)
  const exprCode = (e) => typeof e === 'string' ? (cands.has(e) ? CODE | TWICE | held(e) : 0)
    : Array.isArray(e) && e[0] === '=' && e.length === 3 && typeof e[1] === 'string' && cands.has(e[1]) ? CODE | held(e[1])
    : valueCode(e)
  // a literal a code point's string is in order with as its code is: none, or a unit below the surrogates
  const below = (e) => unitLit(e) && (!e[1].length || e[1].charCodeAt(0) < 0xD800)

  /** The code of the unit of `recv` at `idx`: NaN where there is none. */
  const unitAt = (recv, idx) => {
    const how = unitIndex(recv, idx), at = (i) => callNode(['.', rw(recv, VALUE), 'charCodeAt'], i)
    if (how === 1) return at(rw(idx, VALUE))
    usesMath = true
    const whole = (i, again) => ['===', i, callNode('math.trunc', again)]
    if (how === 2) return ['?:', whole(cloneNode(idx), cloneNode(idx)), at(cloneNode(idx)), ['nan']]
    // (an index of any shape runs once, into a name)
    const t = temp()
    return ['?:', whole(['=', t, rw(idx, VALUE)], t), at(t), ['nan']]
  }
  /** The code of an operand `exprCode` answers for. */
  const encode = (e) => {
    if (typeof e === 'string') { read.set(e, (read.get(e) ?? 0) + 1); return prime(e) }
    if (e[0] === 'str') return lit(e[1].length ? e[1].charCodeAt(0) : -1)
    if (e[0] === '()') return e[2]
    if (e[0] === '[]') return unitAt(e[1], e[2])
    if (e[0] === '?:') return ['?:', rw(e[1], TEST), encode(e[2]), encode(e[3])]
    return assign(e, TEST)
  }
  /** A write of a held binding: its code's, beside the string's where that is read. */
  const assign = (n, pos) => {
    const name = n[1]
    if (pos === VALUE) valued.add(name)
    if (!shadow.has(name)) return ['=', prime(name), encode(n[2])]
    const code = ['=', prime(name), encode(cloneNode(n[2]))]
    return pos === TEST ? sequence(n, code) : sequence(code, n)
  }
  const declare = (n) => {
    const out = []
    for (let i = 1; i < n.length; i++) {
      const d = n[i], name = typeof d === 'string' ? d : Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null
      if (name == null || !cands.has(name)) { if (Array.isArray(d)) put(d, d.length - 1, rw(d[d.length - 1], VALUE)); out.push(d); continue }
      if (shadow.has(name)) out.push(d)
      out.push(['=', prime(name), typeof d === 'string' ? ['nan'] : encode(shadow.has(name) ? cloneNode(d[2]) : d[2])])
    }
    if (!dry) n.splice(1, n.length - 1, ...out)
    return n
  }
  /** A comparison of two values held as codes, or of one with undefined; null where it is none. */
  const compare = (n) => {
    const op = n[0], a = exprCode(n[1]), b = exprCode(n[2]), not = op === '!==' || op === '!='
    if (EQUALITY.has(op)) {
      const missing = (e) => isLit(e) && (e[1] === undefined || e[1] === null && (op === '==' || op === '!='))
      const side = a && !(a & LIT) && missing(n[2]) ? n[1] : b && !(b & LIT) && missing(n[1]) ? n[2] : null
      if (side != null) { const there = ['>=', encode(side), lit(-1)]; return not ? there : ['!', there] }
    }
    if (!a || !b || a & b & LIT) return null
    // (the size tier reads a unit compared where it is read by one call: emit/comparisons.js)
    if (lean && EQUALITY.has(op) && (a | b) & LIT && Array.isArray(a & LIT ? n[2] : n[1]) && (a & LIT ? n[2] : n[1])[0] === '[]') return null
    if (RELATIONAL.has(op) && (a | b) & POINT && !(a & POINT ? below(n[2]) : below(n[1]))) return null
    if (RELATIONAL.has(op) || !(a & b & UNDEF)) return [op, encode(n[1]), encode(n[2])]
    if (!canHold && !(a & b & TWICE)) return null
    // either may be undefined, which equals itself
    const x = encode(n[1]), y = encode(n[2])
    const tx = a & TWICE ? x : temp(), ty = b & TWICE ? y : temp()
    const eq = ['||', ['===', a & TWICE ? x : ['=', tx, x], b & TWICE ? y : ['=', ty, y]], ['&&', ['!==', tx, tx], ['!==', ty, ty]]]
    return not ? ['!', eq] : eq
  }
  /** `c.charCodeAt(0)` of a held binding, or of a unit where it is read (`s[i].charCodeAt(0)`): its code,
   *  and where there is no unit what the string answers. */
  const unitCode = (n) => {
    const f = n[1]
    if (!Array.isArray(f) || f[0] !== '.' || (f[2] !== 'charCodeAt' && f[2] !== 'codePointAt')) return null
    if (n.length > 3 || (n.length === 3 && n[2] != null && !(intLit(n[2]) && n[2][1] === 0))) return null
    const cold = (c) => callNode(['.', ['?:', ['===', c, lit(-1)], ['str', ''], [, undefined]], f[2]], lit(0))
    if (typeof f[1] !== 'string') {
      if (!canHold || !Array.isArray(f[1]) || f[1][0] !== '[]' || !valueCode(f[1])) return null
      const t = temp()
      return ['?:', ['>=', ['=', t, encode(f[1])], lit(0)], t, cold(t)]
    }
    if (!cands.has(f[1])) return null
    const c = encode(f[1])
    // (the first unit of a code point past one unit's: its high surrogate)
    const unit = points.has(f[1]) && f[2] === 'charCodeAt' ? ['?:', ['>', c, lit(0xFFFF)], ['+', ['>>', ['-', c, lit(0x10000)], lit(10)], lit(0xD800)], c] : c
    if (known.has(f[1]) || !hollow.has(f[1])) return unit
    return ['?:', ['>=', c, lit(0)], unit, cold(c)]
  }

  // (`list`: n is a call's arguments, each of them a value)
  const rw = (n, pos, list = false) => {
    if (typeof n === 'string') {
      if (!cands.has(n)) return n
      if (pos === TEST) return ['>=', encode(n), lit(0)]
      // (a name that stands alone as a statement is read by nobody: `x ??= y` of one never nullish leaves it)
      if (pos === STMT) return lit(0)
      valued.add(n)
      return n
    }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === '=>') return n
    const op = n[0], last = n.length - 1
    if (op === '!' && n.length === 2) { put(n, 1, rw(n[1], TEST)); return n }
    if ((op === '&&' || op === '||') && n.length === 3) {
      const left = rw(n[1], pos === VALUE ? VALUE : TEST)
      put(n, 1, left); put(n, 2, under(proves(left, op === '&&', []), () => rw(n[2], pos)))
      return n
    }
    if (n.length === 3 && (RELATIONAL.has(op) || EQUALITY.has(op))) { const r = compare(n); if (r) { changed = true; return r } }
    if (op === '()') { const r = unitCode(n); if (r) { changed = true; return r } }
    if (op === '=' && n.length === 3 && typeof n[1] === 'string' && cands.has(n[1])) return pos === TEST ? ['>=', assign(n, TEST), lit(0)] : assign(n, pos)
    if (pos === TEST && valueCode(n)) { changed = true; return ['>=', encode(n), lit(0)] }
    if (op === 'let' || op === 'const') return declare(n)
    if (op === '.') { put(n, 1, rw(n[1], VALUE)); return n }
    if (op === ';' || (op === '{}' && n.length === 2 && Array.isArray(n[1]) && BLOCK.has(n[1][0]))) { for (let i = 1; i < n.length; i++) put(n, i, rw(n[i], STMT)); return n }
    if ((op === 'if' || op === '?:') && n.length >= 3 && n.length <= 4) {
      const test = rw(n[1], TEST), arm = op === 'if' ? STMT : pos
      put(n, 1, test)
      for (let i = 2; i < n.length; i++) put(n, i, under(proves(test, i === 2, []), () => rw(n[i], arm)))
      return n
    }
    if (op === 'while' && n.length === 3) { put(n, 1, rw(n[1], TEST)); put(n, 2, rw(n[2], STMT)); return n }
    if (op === 'for' && n.length === 5) { put(n, 1, rw(n[1], STMT)); put(n, 2, rw(n[2], TEST)); put(n, 3, rw(n[3], STMT)); put(n, 4, rw(n[4], STMT)); return n }
    if (op === 'label' && n.length === 3) { put(n, 2, rw(n[2], STMT)); return n }
    if (op === '(') { put(n, 1, rw(n[1], pos)); return n }
    if (op === ',') { for (let i = 1; i < n.length; i++) put(n, i, rw(n[i], !list && i < last ? STMT : pos)); return n }
    for (let i = 1; i < n.length; i++) put(n, i, rw(n[i], VALUE, isArgList(n, i)))
    return n
  }

  // Which bindings are worth holding: one whose code something reads, and whose string either nothing
  // reads or can be made twice. A binding let go changes what the others' comparisons read: asked again.
  // (a body that is an expression is its function's value)
  const whole = Array.isArray(body) && body[0] === '{}' && body.length === 2 && Array.isArray(body[1]) && BLOCK.has(body[1][0]) ? STMT : VALUE
  for (;;) {
    read.clear(); valued.clear()
    rw(body, whole)
    let dropped = false
    for (const name of [...cands.keys()]) {
      const twice = valued.has(name)
      if (read.get(name) && !(twice && !sites.get(name).every(s => s === BARE || pure(s[2])))) { if (twice) shadow.add(name); else shadow.delete(name); continue }
      cands.delete(name); shadow.delete(name); dropped = true
    }
    if (!dropped) break
  }
  if (!changed && !cands.size) return walked
  dry = false; changed = false
  const out = rw(body, whole)
  if (out !== body) body.splice(0, body.length, ...out)
  if (temps.length) body[1].splice(1, 0, ['let', ...temps])
  if (usesMath) includeModule('math')
  return true
}

export const unitCodes = () => {
  if (!ctx.transform.optimize?.unitCodes) return false
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const view = ctx.summary?.at(func.sig)
    if (!view) continue
    let rewrote = unitCodesIn(func.body, view, frameNode(func))
    // a closure's values, in its own body with its own view
    walkAst(func.body, { enter: (n) => {
      if (n[0] !== '=>') return
      const cv = ctx.summary.at(n[1])
      if (cv && Array.isArray(n[2]) && unitCodesIn(n[2], cv, [';', n[1], n[2]])) rewrote = true
    } })
    // rewritten in place: the facts cached for the body describe what it was
    if (rewrote) { invalidateProgramFactsCache(func.body); invalidateBodies([func.body]); changed = true }
  }
  return changed
}
