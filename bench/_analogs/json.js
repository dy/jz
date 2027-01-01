// A parser of JSON text: written here. A class that holds its place and the character there as a text of one.
import { mix, medianUs, printResult } from '../_lib/benchlib.js'
class Node_ { isText() { return false } isNumber() { return false } isList() { return false } isRecord() { return false } size() { return 0 } }
class Word extends Node_ { constructor(v) { super(); this.v = v } }
class Text extends Node_ { constructor(v) { super(); this.v = v } isText() { return true } size() { return this.v.length } }
class Num extends Node_ { constructor(v) { super(); this.v = v } isNumber() { return true } }
class List extends Node_ { constructor() { super(); this.items = [] } add(v) { if (v === null) throw new Error('no value'); this.items.push(v) } isList() { return true } size() { return this.items.length } at(i) { return this.items[i] } }
class Rec extends Node_ {
  constructor() { super(); this.names = []; this.vals = []; this.tab = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }
  slot(name) { return name.length * 7 & 15 }
  add(name, v) { const s = this.slot(name); this.tab[s] = this.names.length < 255 ? this.names.length + 1 & 255 : 0; this.names.push(name); this.vals.push(v) }
  get(name) { let i = this.tab[this.slot(name)] - 1; if (i < 0 || this.names[i] !== name) { i = -1; for (let k = 0; k < this.names.length; k++) if (this.names[k] === name) i = k } return i < 0 ? null : this.vals[i] }
  isRecord() { return true } size() { return this.names.length }
}
class ParseError { constructor(what, at, line, col) { this.what = what; this.at = at; this.line = line; this.col = col } }
class Parser {
  constructor(text) { this.text = text; this.at = -1; this.line = 1; this.col = 0; this.ch = null; this.held = ''; this.from = -1 }
  parse() { this.next(); this.blank(); const v = this.value(); this.blank(); if (this.at < this.text.length) throw this.wrong('end'); return v }
  value() {
    switch (this.ch) {
      case 'n': return this.word('null')
      case 't': return this.word('true')
      case 'f': return this.word('false')
      case '"': return new Text(this.quoted())
      case '[': return this.list()
      case '{': return this.record()
      case '-': case '0': case '1': case '2': case '3': case '4': case '5': case '6': case '7': case '8': case '9': return this.number()
    }
    throw this.wrong('value')
  }
  list() {
    this.next(); const a = new List(); this.blank()
    if (this.take(']')) return a
    do { this.blank(); a.add(this.value()); this.blank() } while (this.take(','))
    if (!this.take(']')) throw this.wrong("',' or ']'")
    return a
  }
  record() {
    this.next(); const o = new Rec(); this.blank()
    if (this.take('}')) return o
    do { this.blank(); if (this.ch !== '"') throw this.wrong('name'); const k = this.quoted(); this.blank(); if (!this.take(':')) throw this.wrong("':'"); this.blank(); o.add(k, this.value()); this.blank() } while (this.take(','))
    if (!this.take('}')) throw this.wrong("',' or '}'")
    return o
  }
  word(w) { for (let i = 0; i < w.length; i++) { if (this.ch !== w.charAt(i)) throw this.wrong("'" + w.charAt(i) + "'"); this.next() } return new Word(w) }
  quoted() { this.next(); this.begin(); while (this.ch !== '"') { if (this.ch === '\\') { this.pause(); this.escape(); this.begin() } else this.next() } const s = this.end(); this.next(); return s }
  escape() { this.next(); switch (this.ch) { case '"': case '/': case '\\': this.held += this.ch; break; case 'b': this.held += '\b'; break; case 'f': this.held += '\f'; break; case 'n': this.held += '\n'; break; case 'r': this.held += '\r'; break; case 't': this.held += '\t'; break; default: throw this.wrong('escape') } this.next() }
  number() { this.begin(); this.take('-'); const first = this.ch; if (!this.digit()) throw this.wrong('digit'); if (first !== '0') while (this.digit()) { } this.fraction(); this.power(); return new Num(this.end()) }
  fraction() { if (!this.take('.')) return false; if (!this.digit()) throw this.wrong('digit'); while (this.digit()) { } return true }
  power() { if (!this.take('e') && !this.take('E')) return false; if (!this.take('+')) this.take('-'); if (!this.digit()) throw this.wrong('digit'); while (this.digit()) { } return true }
  take(c) { if (this.ch !== c) return false; this.next(); return true }
  digit() { if (!this.isDigit()) return false; this.next(); return true }
  blank() { while (this.isBlank()) this.next() }
  next() { if (this.ch === '\n') { this.line++; this.col = 0 } this.at++; if (this.at < this.text.length) this.ch = this.text.charAt(this.at); else this.ch = null; this.col++ }
  begin() { this.from = this.at }
  pause() { const to = this.ch === null ? this.at : this.at; this.held += this.text.substring(this.from, to); this.from = -1 }
  end() { const from = this.from, to = this.at; this.from = -1; if (this.held === '') return this.text.substring(from, to); this.held += this.text.substring(from, to); const s = this.held; this.held = ''; return s }
  wrong(what) { return this.ch === null ? new ParseError('unexpected end', this.at, this.line, this.col) : new ParseError('expected ' + what, this.at, this.line, this.col) }
  isBlank() { return this.ch === ' ' || this.ch === '\t' || this.ch === '\n' || this.ch === '\r' }
  isDigit() { return this.ch === '0' || this.ch === '1' || this.ch === '2' || this.ch === '3' || this.ch === '4' || this.ch === '5' || this.ch === '6' || this.ch === '7' || this.ch === '8' || this.ch === '9' }
}
const make = () => {
  let s = '{"head":{"requestClass":"Q","timeout":false,"n":null},"rows":['
  for (let i = 0; i < 150; i++) { if (i) s += ','; s += '[' + i + ',"create","Label' + (i % 7) + '",{"parent":"w' + (i * 3) + '","style":["READ","WRAP"],"bounds":[' + i + ',0,' + (i * 17 % 640) + ',-1.5e3],"text":"a \\"b\\" c","on":true}]' }
  return s + ']}'
}
const doc = make()
const run = (k) => { let t = 0; for (let i = 0; i < k; i++) { const v = new Parser(doc).parse(); if (!v.isRecord() || !v.get('head').isRecord() || !v.get('rows').isList()) return -1; t += v.get('rows').size() + v.get('rows').at(i % 150).at(3).size() } return t }

export let main = () => {
  let h = mix(0, run(60) | 0)
  const samples = new Float64Array(21)
  for (let i = 0; i < 21; i++) { const t0 = performance.now(); const v = run(60); samples[i] = performance.now() - t0; h = mix(h, v | 0) }
  printResult(medianUs(samples), h >>> 0, 60, 1, 21)
}
