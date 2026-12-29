// Reads and conversions that ask the runtime nothing, where the summary knows every value there is: a Number beside null,
// undefined or a truth value converts where it stands (src/ir/coerce.js toNumF64), a field read once for several uses in
// a closure's body is still the field's (src/compile/cse-load.js), and a key that is a Number or missing names an element
// of an array or nothing (src/summary/query.js missesKey). None of them may allocate, so no frame opens for them.
// Every answer is Node's.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { agree, jzWat } from './util.js'

const TEXT = `export let t = (v) => 'text of ' + v + ('41' * 1)\n`   // a program whose strings do convert
// The functions of the program itself, the runtime's and `t` left out.
const program = (text) => text.split(/\n(?=  \(func )/).filter(f => /^  \(func \$(?!__|t[$\s(])/.test(f)).join('\n')

test('quiet reads: a Number that may be missing converts with no call', () => {
  // (a counter its object is given by a method, not by its constructor: missing until then)
  const src = `${TEXT}class C { start() { this.n = 0; this.m = null; this.on = false } step(k) { this.n++; this.m += k; return this.n * 2 + this.m - this.on } }
    const c = new C()
    export let f = (k) => { c.start(); let s = 0; for (let i = 0; i < 4; i++) s += c.step(k); return s }`
  for (const optimize of levels(2, 'speed')) {
    const built = jzWat(src, { optimize })
    ok(!/call \$__to_num/.test(program(built.wat)), `${JSON.stringify(optimize)}: no ToNumber of the runtime's`)
    agree(built, 'f', [3])
  }
})

test('quiet reads: every value a field may hold, by every operator that converts', () => {
  const held = ['5', '-2.5', '-0', '0 / 0', 'null', 'undefined', 'true', 'false'], ops = {
    sum: 'o.v + 1', product: 'o.v * 2', word: 'o.v | 0', minus: '-o.v', step: 'o.v++, o.v', add: 'o.v += 2.5, o.v', above: 'o.v > 0.5', floor: 'Math.floor(o.v)', shift: 'o.v >>> 1', less: '1 < o.v', num: 'Number(o.v)',
  }
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    // Numbers beside the missing values, beside the truth values, and beside all of them
    for (const kinds of [held.slice(0, 6), [...held.slice(0, 4), 'true', 'false'], held]) {
      const src = `${TEXT}class O { put(v) { this.v = v } }
        const o = new O(), give = (i) => { ${kinds.map((v, i) => `if (i === ${i}) o.put(${v})`).join('; ')} }
        ${Object.entries(ops).map(([name, e]) => `export let ${name} = (i) => { give(i); return ${e.includes(',') ? `(${e})` : e} }`).join('\n')}`
      const built = jzWat(src, { optimize })
      for (const name of Object.keys(ops)) for (let i = 0; i < kinds.length; i++) agree(built, name, [i])
    }
  }
})

test('quiet reads: a field read once for several uses in a closure is the field', () => {
  const src = `class T { constructor(p, fn, link) { this.p = p; this.fn = fn; this.link = link; this.held = false } }
    class S {
      go(n) {
        this.list = null; this.now = null; this.table = [null, null, null]
        this.add(0, 5, (i) => { if (i === 0) return this.now.link; return this.free(i % 3) })
        this.add(1, 3, (i) => this.free((i + 1) % 3))
        this.add(2, 9, (i) => this.now.link)
        let r = 0
        for (let k = 0; k < n; k++) { this.now = this.list; for (let i = 0; i < 4 && this.now !== null; i++) { r = r * 3 % 1009 + this.now.p; const t = this.now; this.now = t.fn(i) } }
        return r
      }
      free(i) { const t = this.table[i]; if (t === null) return null; t.held = false; return t.p > this.now.p ? t : this.now }
      add(i, p, fn) { const t = new T(p, fn, this.list); this.list = t; this.table[i] = t }
    }
    export let f = (n) => new S().go(n)`
  for (const optimize of levels(2, 'speed')) {
    const built = jzWat(src, { optimize })
    ok(!/call \$__dyn_get/.test(built.wat), `${JSON.stringify(optimize)}: no dynamic read`)
    agree(built, 'f', [6])
  }
})

test('quiet reads: a key that may be missing names an element or nothing', () => {
  const src = `class P { constructor(d) { this.d = d; this.data = [4, 5, 6] } }
    export let f = (n) => {
      const ps = [new P(0), new P(undefined), new P(2), new P(5), new P(1.5)]
      let s = 0
      for (let i = 0; i < n; i++) { const p = ps[i % 5], v = p.data[p.d]; s = s * 3 + (v === undefined ? 1 : v) }
      return s
    }`
  for (const optimize of levels(2, 'speed')) {
    const built = jzWat(src, { optimize })
    ok(!/call \$__(dyn_get|arr_prop)/.test(built.wat), `${JSON.stringify(optimize)}: no dynamic read`)
    agree(built, 'f', [11])
  }
})

test('quiet reads: what a program stores under such a name is found', () => {
  const keys = '[0, undefined, 2, null, true, false, 1.5, -1, 0 / 0, 7]'
  const read = (stores, xs = '[1, 2, 3]') => `const xs = ${xs}, ks = ${keys}, put = (k, v) => { xs[k] = v }; ${stores}
    export let f = () => ks.map((k) => String(xs[k])).join()`
  const forms = {
    none: read(''), undefined: read('xs[undefined] = 9'), null: read(`xs['null'] = 8`), true: read(`xs['true'] = 'yes'`), false: read('xs[false] = 0'),
    fraction: read('xs[1.5] = 1.25'), nan: read('xs[0 / 0] = 4'), below: read('xs[-1] = 6'), run: read(`put('undefined', 'u'); put('x', 'y')`), text: read('', `'text of many'`),
  }
  for (const optimize of levels(0, 2, 'speed', 'size')) for (const src of Object.values(forms)) agree(jzWat(src, { optimize }), 'f')
})
