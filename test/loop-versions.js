// One driver for the plan's loop versions (plan/versions.js): the walk, the
// loops it admits, the copy and the form a version takes are one for every
// pass that copies a loop under a test.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, run } from './util.js'

// A loop under a label is the one its `continue` names: no test can stand in its place.
// (unswitch-loops copied it, the label then on an `if`, and the speed tier failed to compile.)
const labeled = `export let f = (n, flag) => {
  let s = 0
  outer: for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (j > i) continue outer
      s += flag ? i * j : i + j
    }
  }
  return s
}`

test('loop versions: a loop under a label is left as written, the loops in it versioned', () => {
  const host = oracle(labeled)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const m = run(labeled, { optimize })
    for (const [n, flag] of [[5, 1], [5, 0], [0, 1], [9, true]]) is(m.f(n, flag), host.f(n, flag), `f(${n}, ${flag}) at ${optimize}`)
  }
})
