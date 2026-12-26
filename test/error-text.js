/**
 * An Error as text (Error.prototype.toString, ECMA-262 20.5.3.4) by every way to ask for it, of an error of the
 * language's, one the runtime throws and one of a class over them: `new Error('z').toString()` was `[object Object]`,
 * as was an error in a list joined, compared with a string or taken for a key. Every answer is Node's.
 */
import test from 'tst'
import { is } from 'tst/assert.js'
import { agree, jz, oracle } from './util.js'
import { levels } from './_matrix.js'

const agrees = (rows) => { for (const [label, body] of rows) agree(`export let f = (n) => { ${body} }`, 'f', [5], undefined, label) }

test('error text: the language\'s errors', () => agrees([
  ['toString', `const e = new TypeError('q'); return e.toString() + new Error('z').toString()`],
  ['String, a template, a sum', `const e = new TypeError('q'); return String(e) + \`\${e}\` + e + 1`],
  ['one of two objects', `const e = n > 9 ? { a: 1 } : new RangeError('r'); return e.toString() + String(e) + \`\${{ a: 1 }}\``],
  ['a plain object beside one', `const o = { a: 1 }; const e = new Error('x'); return o.toString() + String(o) + e.message`],
  ['an error or null', `const e = n > 9 ? new Error('x') : null; return String(e)`],
  ['in a list', `return [new Error('a'), new TypeError('b')].map(String).join('|') + [new Error('a'), 1].join() + [new Error('c')]`],
  ['compared with a string', `const e = new Error('a'); return (e == 'Error: a') + '|' + (e == 'a')`],
  ['a key', `const o = {}; const e = new Error('a'); o[e] = 3; return Object.keys(o).join()`],
  ['of a caller\'s kind', `const text = (x) => x.toString(); return text(n > 9 ? 'a' : new Error('u')) + text('s')`],
  ['caught', `try { throw new SyntaxError('t') } catch (e) { return e.toString() + String(e) }`],
  ['one the runtime throws', `try { null.x; return 1 } catch (e) { return typeof e.toString() + (String(e) === e.toString()) + (e.toString().slice(0, 11)) }`],
  ['its class\'s tag stays', `return Object.prototype.toString.call(new Error('q'))`],
]))

test('error text: a name or a message given another value', () => agrees([
  ['another name', `const e = new Error('x'); e.name = 'Mine'; return String(e) + e.toString()`],
  ['no name', `const e = new Error('x'); e.name = ''; return String(e) + '|' + e.toString()`],
  ['neither', `const e = new Error(''); e.name = ''; return '[' + String(e) + ']'`],
  ['no message', `return String(new Error()) + '|' + new RangeError().toString()`],
  ['undefined, which is the default of each', `const e = new Error('x'), d = new Error('y'); e.name = undefined; d.message = undefined; return String(e) + '|' + d`],
  ['a number', `const e = new Error('x'); e.message = 5; return String(e)`],
]))

test('error text: a class over an error', () => {
  const classes = [
    ['its own name', `class E extends Error { constructor(m) { super(m); this.name = 'E' } }`],
    ['a getter', `class E extends Error { get name() { return 'E' } }`],
    ['a getter of a field, read once the constructor is done', `class E extends Error { constructor(m) { super(m); this.code = 7; if (m === 'none') return } get name() { return 'E' + this.code } }`],
    ['the prototype\'s name', `class E extends Error { }\nE.prototype.name = 'E'`],
    ['the prototype\'s name, the instance\'s ahead of it', `class E extends Error { constructor(m) { super(m); if (m === 'q') this.name = 'own' } }\nE.prototype.name = 'E'`],
    ['a message of the class\'s', `class E extends Error { constructor(k) { super(); this.k = k } get message() { return 'm' + this.k } }`],
    ['no name of its own', `class E extends RangeError { }`],
    ['its own toString', `class E extends Error { toString() { return 'mine' } }`],
    ['a class between', `class D extends Error { get name() { return 'D' } }\nclass E extends D { constructor(m) { super('p:' + m) } get name() { return 'E' } }`],
    ['a constructor function', `function E(m) { this.message = m }\nE.prototype = Object.create(Error.prototype)\nE.prototype.name = 'E'\nE.prototype.constructor = E`],
  ]
  const asked = `[String(e), \`\${e}\`, '' + e, e.toString(), [e, 1].join(), text(e), e.name, e.message, e[k[0]], e[k[1]], caught(e), new Error('z').toString()].join('|')`
  for (const [label, src] of classes) {
    const whole = `${src}\nconst text = (x) => x.toString()\nconst caught = (e) => { try { throw e } catch (x) { return x.toString() + String(x) } }\nconst k = ['name', 'message']\nexport let f = () => { const e = new E('q'); return ${asked} }`
    const want = oracle(whole).f()
    for (const optimize of levels(false, true, 'size', 'speed')) is(jz(whole, { optimize }).exports.f(), want, `${label} @${optimize}`)
  }
})
