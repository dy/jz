// A name that holds one value after another, none read once the next is there, is a binding for each (prepare/split-lives.js);
// a do-while whose test holds where it is entered is a while (plan/entered-loops.js). Each program is asked beside JavaScript.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels, onKernel } from './_matrix.js'
import { agree, compile, funcWat, wat } from './util.js'

const all = (src, name, rows, label) => { for (const optimize of levels(0, 2, 3)) for (const args of rows) agree(src, name, args, { optimize }, `${label}: ${name}(${args}) at ${optimize}`) }

test('split lives: a counter and a swap that share their names with others', () => {
  all(`export let f = (n) => {
    var a = [], i, j, t, h = 0
    for (i = 0; i < n; i++) a[i] = i * 3 % 7
    if (n > 3) { i = 1; j = n - 1; do { t = a[i]; a[i] = a[j]; a[j] = t; i++; j-- } while (i < j) }
    for (i = 0.5; i < n; i += 1.25) h += i
    for (i = 0, j = n; i < j; i++, j--) { t = a[i]; h = h * 3 + t }
    t = 'x'; if (n & 1) { t = a[0]; h += t }
    return h + '/' + i + '/' + j + '/' + t
  }`, 'f', [[0], [1], [4], [5], [9]], 'shared names')
})

test('split lives: a value read past the list it was given in stays the name\'s', () => {
  // past the list's end, by the loop's next round, where a break or a continue goes, through a label named as the name is
  all(`export let end = (n) => { var t = 1, h = 0; if (n > 1) { t = n * 2; h = t } return h + t }
    export let round = (n) => { var t = 0, h = 0, k; for (k = 0; k < n; k++) { h += t; t = k * k; h += t } return h }
    export let out = (n) => { var t = 5, h = 0, k; for (k = 0; k < 9; k++) { if (k === n) { t = k; h += t; break } t = 0 } return h * 10 + t }
    export let on = (n) => { var t = 5, h = 0, k; for (k = 0; k < 9; k++) { h += t; if (k === n) { t = 100; h += t; continue } t = 0 } return h }
    export let named = (n) => { var t = 1, h = 0, k; t: for (;;) { for (k = 0; k < 4; k++) { if (k === n) { t = k + 7; h += t; break t } t = 3; h += t } h += 50; if (h > 90) break } return h }
    export let given = (t, n) => { var h = t; if (n > 0) { t = n * 3; h += t } for (t = 0; t < n; t++) h += t; return h }`, 'end', [[0], [3]], 'past the list')
  const src = `export let round = (n) => { var t = 0, h = 0, k; for (k = 0; k < n; k++) { h += t; t = k * k; h += t } return h }`
  all(src, 'round', [[0], [1], [5]], 'the next round')
})

test('split lives: what a handler or a finally reads', () => {
  all(`const bad = (k) => { if (k === 2) throw 1; return k }
    export let f = (n) => {
      var t = 9, h = 0, k
      for (k = 0; k < n; k++) {
        try { t = k + 10; h += t; h += bad(k); t = 0 } catch (e) { h += t * 100 }
        try { if (k === 3) { t = 77; h += t; continue } t = 1 } finally { h += t }
      }
      return h
    }`, 'f', [[0], [1], [3], [5]], 'handlers')
})

test('split lives: a name a closure holds is one cell', () => {
  all(`export let f = (n) => {
    var t = 0, h = 0, k, get = () => t
    for (k = 0; k < n; k++) { h += get(); if (k & 1) { t = k; h += get() * 2 } }
    return h + get()
  }`, 'f', [[0], [4], [7]], 'a cell')
})
