// What a loop's head and the declarations around it say of the loop holds where nothing gives it anew: the bound the
// head declares, the counter's start, a stride, a cursor stepped beside them. Each program answers what Node answers.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, run } from './util.js'

/** Rows `[name, source of f, …calls]`, each call its arguments. */
const check = (rows) => {
  for (const [name, src, ...calls] of rows) for (const optimize of levels(0, 2, true, 'size', 3)) {
    const want = oracle(src), got = run(src, { optimize })
    for (const args of calls) is(got.f(...args), want.f(...args), `${name} at ${optimize}: f(${args})`)
  }
}

test('loop heads: a bound the head declares bounds nothing once it is given anew', () => check([
  // (forty stores under a bound of four, past the array of eight, went into the one beside it)
  ['a store under a literal, the body giving it anew', `export let f = (m) => {
    const a = new Float64Array(8), b = new Float64Array(64); let s = 0
    for (let i = 0, n = 4; i < n; i++) { a[i] = i; if (i === 2) n = m }
    for (let i = 0; i < 64; i++) s += b[i]
    return [a.join(), s].join('|')
  }`, [40], [6], [3]],
  ['a read of an array under one', `export let f = (m) => {
    const xs = [1, 2, 3, 4, 5]; let out = ''
    for (let i = 0, n = 4; i < n; i++) { out += xs[i] + ','; if (i === 2) n = m }
    return out
  }`, [7], [5], [0]],
  ['a later declarator giving it anew', `export let f = (m) => {
    const xs = [1, 2, 3, 4, 5]; let out = ''
    for (let i = 0, n = 4, v = (n = m); i < n; i++) out += xs[i] + ','
    return out
  }`, [7], [2]],
]))

test('loop heads: an array built by pushes is as long as its loop runs, its counter moved by the head included', () => check([
  // (taken for four long, its last element was read out of the memory past it)
  ['a counter a later declarator steps back', `const mk = () => { const a = []; for (let i = 0, v = i--; i < 4; i++) a.push(i); return a }
    export let f = () => { const a = mk(); let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s + a.length }`, []],
  ['one it steps on', `const mk = () => { const a = []; for (let i = 0, v = i++; i < 4; i++) a.push(i); return a }
    export let f = () => { const a = mk(); let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s + a.length }`, []],
  ['one it gives anew', `const mk = () => { const a = []; for (let i = 0, v = (i = 2); i < 4; i++) a.push(i); return a }
    export let f = () => { const a = mk(); let s = ''; for (let i = 0; i < 6; i++) s += a[i] + ','; return s + a.length }`, []],
]))

test('loop heads: a stride the loop itself writes is no stride of one', () => check([
  // (the copy that steps by one was taken for each round by the stride of the round before)
  ['declared by a nested head, another each round', `const xs = new Float64Array(64)
    export let f = (n) => {
      let s = 0, ix = 0
      for (let i = 0; i < 64; i++) xs[i] = i
      for (let r = 0; r < 3; r++) for (let i = 0, sx = 1 + r; i < n; i++) { s += xs[ix]; ix += sx }
      return [s, ix].join()
    }`, [3], [5]],
  ['stepped by the head', `const xs = new Float64Array(64)
    export let f = (n, sx) => {
      let s = 0, ix = 0
      for (let i = 0; i < 64; i++) xs[i] = i
      for (let i = 0, v = sx++; i < n; i++) { s += xs[ix]; ix += sx }
      return [s, ix, sx].join()
    }`, [3, 0], [5, 1], [5, 2]],
  ['given anew by the test', `const xs = new Float64Array(64)
    export let f = (n, sx) => {
      let s = 0, ix = 0
      for (let i = 0; i < 64; i++) xs[i] = i
      for (let i = 0; i < n && (sx = 2); i++) { s += xs[ix]; ix += sx }
      return [s, ix, sx].join()
    }`, [3, 1], [5, 1]],
]))

test('loop heads: a cursor stepped in a nest runs as far as its loops do, their heads, tests and steps included', () => check([
  // (its end was taken from the trips of the loops whose bodies step it: the store ran past its array)
  ['moved by a nested loop\'s step', `const a = new Float64Array(12), b = new Float64Array(8), g = new Float64Array(12)
    export let f = (n, m, r0) => {
      let r = r0, h = 0
      for (let i = 0; i < n; i++) { h = b[i]; for (let j = 0; j < m; j++, r++) { } a[r] = 1 }
      return g.join() + '|' + h
    }`, [6, 4, 0], [2, 3, 0]],
  ['by its test', `const a = new Float64Array(12), b = new Float64Array(8), g = new Float64Array(12)
    export let f = (n, m, r0) => {
      let r = r0, h = 0
      for (let i = 0; i < n; i++) { h = b[i]; for (let j = 0; j < m && r++ >= 0; j++) { } a[r] = 1 }
      return g.join() + '|' + h
    }`, [6, 4, 0], [2, 3, 0]],
  ['beside a nested loop that counts down', `export let f = (r0, n, m) => {
      const a = new Uint32Array(12), g = new Uint32Array(6).fill(1); let r = 0, s = 0, i = m
      while (i) { for (let j = m; j >= 0; j--) { s = a[j] ? 1 : 1; a[r++] = j } a[r] = 2; i-- }
      return g.join() + s
    }`, [0, 0, 3], [0, 0, 5], [0, 0, 2]],
]))

test('loop heads: the declarators of one declaration run in turn', () => check([
  // (the loop was given the start the first declarator says, a round too many)
  ['a later one steps the counter', `export let f = (n) => { let r = 0; let i = 0, v = i++; while (i < n) { r++; i++ } return [r, i, v].join() }`, [4], [1], [0]],
  ['gives it anew', `export let f = (n) => { let r = 0; let i = 0, v = (i = 2); while (i < n) { r += i; i++ } return [r, i, v].join() }`, [4], [1], [7]],
  ['steps a cursor of the loop', `const a = new Int32Array([1, 2, 3, 4, 5, 6, 7, 8])
    export let f = (n) => { let s = 0; let k = 0, i = 0, v = k++; while (i < n) { s = s * 3 + a[k]; k++; i++ } return [s, k, v].join() }`, [4], [6], [0]],
]))

test('loop heads: a step in a loop\'s head counts beside the rounds\'', () => check([
  // (the guard that keeps a word below 2^31 counted the body's steps alone: the sum wrapped)
  ['of a nested loop', `export let f = (r0, n) => {
      let r = (r0 | 0) & 2147483647, h = 0
      for (let i = 0; i < n; i++) { for (let j = 0, v = r++; j < 2; j++) { h = (h + v) % 1000003 } r++ }
      return [h, r].join()
    }`, [2147483640, 5], [2147483640, 3], [0, 5]],
  ['of the loop itself', `export let f = (r0, n) => {
      let r = r0 | 0, h = 0
      for (let i = 0, v = r++; i < n; i++) { h = (h + r + v) % 1000003; r++ }
      return [h, r].join()
    }`, [0, 3], [2147483640, 7], [2147483645, 2], [2147483646, 1], [2147483647, 0]],
  ['of a module\'s cursor', `let r = 0; const k = new Int32Array([3, 1, 2, 5])
    export let f = (r0, n) => {
      r = r0 | 0; let h = 0
      for (let i = 0; i < n; i++) { for (let j = 0, v = r++; j < 2; j++) h = (h + v + k[j]) % 1000003; r++ }
      return [h, r].join()
    }`, [0, 3], [2147483640, 3], [2147483640, 5], [2147483645, 2]],
  ['that moves the nested loop\'s own counter', `export let f = (r0, n) => {
      let r = r0 | 0, h = 0
      for (let i = 0; i < n; i++) for (let j = 0, v = j--; j < 3; j++) { h = (h + r + v) % 1000003; r++ }
      return [h, r].join()
    }`, [0, 3], [2147483636, 3], [2147483640, 2]],
  ['a ring set to the word\'s end beside its wrap', `const a = new Int32Array([1, 2, 3, 4])
    export let f = (w0, n, m) => {
      let w = w0 | 0, s = 0, x = n
      while (x > 1) { if (x < 9) w = 2147483647; s = (s + a[w & 3]) | 0; w++; if (w >= m) w = 0; x = x / 2 }
      return [s, w].join()
    }`, [0, 100, 3], [0, 5000, 3], [1, 2, 9]],
]))

test('loop heads: a counter starts where the declarators before its own left the head', () => check([
  // (the start was read past the whole head, and an array the head shortens kept its length)
  ['a later one steps the name it starts from', `export let f = (m) => { const xs = [1]; let r = 0, q = 0; for (let k = q, e = xs.length, v = q++; k < e; k++, r++) { } return [r, q].join() }`, [0]],
  ['gives it anew', `export let f = (m) => { const xs = [1, 2, 3]; let r = 0, q = 0; for (let k = q, e = xs.length, v = (q = m); k < e; k++, r++) { } return [r, q].join() }`, [2], [0], [5]],
  ['a call moves a module\'s', `let q = 0; const next = () => { q += 2; return q }
    export let f = (m) => { const xs = [1, 2, 3, 4]; let r = 0; q = 0; for (let k = q, e = xs.length, v = next(); k < e; k++, r++) { } return [r, q].join() }`, [0]],
  ['a later one shortens the array the count falls from', `export let f = (m) => { const xs = [1, 1]; let s = 1; for (let j = xs.length - 1, v = xs.pop(); j > 0; j--) s = xs[j]; return String(s) }`, [0]],
  ['replaces it', `export let f = (m) => { let xs = [1, 2, 3], s = ''; for (let j = xs.length - 1, v = (xs = [7]); j >= 0; j--) s += xs[j] + ','; return s }`, [0]],
]))

test('loop heads: a name given a value past the loop stays declared where the head took its counter', () => {
  const sums = (head, past) => `export let f = (x) => { let s = 0, i = 0; ${head} ${past} return s }`, calls = [[0], [2], [5]]
  check(['while (i < 3) { s += i; i++ }', 'for (; i < 3; i++) s += i;'].flatMap(head => [
    // (read by nothing but the test, the sum or the store it stands in: `i` had lost its declaration, and nothing compiled)
    [`${head} a test`, sums(head, 'if (i = x) return 9;'), ...calls],
    [`${head} an arm`, sums(head, 'if (s > x) { i = 7 }'), ...calls],
    [`${head} a sum`, sums(head, 's += (i = x);'), ...calls],
    [`${head} in a loop around it`, `export let f = (x) => { let s = 0; for (let k = 0; k < 2; k++) { let i = 0; ${head} s += (i = x) } return s }`, ...calls],
  ]))
})

test('loop heads: a loop that was left no body measures its list', () => check([
  // (a call whose every effect is a store nobody reads, spliced: the body was a key it could not be)
  ['a list that is none', `let g; const h = (q) => { let z = 0; for (let i = 0; i < g.length; i++) { q = z } }
    export let f = (m) => { try { h(m === 5) } catch (e) { return 'none' } return 'all' }`, [5]],
  ['one given later', `let g; const set = (v) => { g = v }, h = (q) => { let z = 0; for (let i = 0; i < g.length; i++) { q = z } }
    export let f = (m) => { if (m > 2) set([m, 1]); try { h(m === 5) } catch (e) { return 'none' } return 'all' + g.length }`, [1], [5]],
]))

test('loop heads: a count a loop steps beside its counter starts at what it was given', () => {
  const given = [[4, '5'], [0, '5'], [3, null], [0, null], [4, true], [4], [4, 0.1], [4, -3.5], [4, 9007199254740991], [3, 4294967296.75], [0, 0.5], [2, 7]]
  check([
    // (stepped once by the rounds, `'5' + 4`: a parameter's writes were counted, never the value it enters with)
    ['a parameter', `export let f = (n, k) => { let s = 0; for (let i = 0; i < n; i++) { s += i; k++ } return [s, k].join('|') }`, ...given],
    ['one that is the whole round', 'export let f = (n, k) => { for (let i = 0; i < n; i++) ++k; return k }', ...given],
    ['one stepped down in a while', `export let f = (n, k) => { let i = 0; while (i < n) { k -= 2; i++ } return String(k) + i }`, ...given],
    ['one stepped as a word', 'export let f = (n, k) => { for (let i = 0; i < n; i++) k = (k + 3) | 0; return k }', ...given],
    ['one an arm gives a word', 'export let f = (n, k) => { if (n === 3) k = 5; for (let i = 0; i < n; i++) k += 3; return k }', ...given],
    ['a word\'s step after steps that left the words', 'export let f = (n) => { let k = 2000000000; for (let i = 0; i < 4; i++) k += 1000000000; for (let i = 0; i < n; i++) k = (k + 3) | 0; return k }', [0], [2]],
    ['a bitwise join of BigInts', 'export let f = (n, a) => { let k = BigInt(a) | 2n; for (let i = 0; i < n; i++) k++; return String(k) }', [4, 5], [0, 5]],
  ])
})
