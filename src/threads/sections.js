/**
 * The sections of a compile that read and write one function at a time, as a thread runs them:
 * what each reads of the compile comes as data, copied to the thread once a section, and what it
 * says of a function goes back beside the function's tree.
 *
 * A section is `(start, links) => (fns) => [roots, said]`: `start` its facts (made on the
 * compile's own thread, pool.js), `links` what is known of a block by its identity
 * (src/ir/control.js); then the functions of a batch to their roots and, for the function stage,
 * what was said of each.
 *
 * @module threads/sections
 */
import { runOf } from 'watr/optimize'
import { PASSES } from '../optimize/pass-table.js'
import { optimizeFunc } from '../optimize/driver.js'
import { effectsOf } from '../optimize/effects.js'
import { tailStretch } from '../optimize/watr-tail.js'

// Of the facts the function stage takes (the pass table's 'func' entries): those a step makes for the next, those that
// come another way, and the tables a function of a dispatch over them alone reads, which stays on the compile's thread.
const ELSEWHERE = new Set(['copies', 'plan', 'effects', 'loweringLinks', 'fieldKind', 'slotBits', 'icSite', 'warn', 'vectorized', 'loopVerdicts', 'constFnArrays', 'dvArmFns'])
/** The facts copied to a thread as they are. */
export const COPIED = [...new Set(PASSES.filter(p => p.at === 'func').flatMap(p => p.takes))].filter(k => !ELSEWHERE.has(k))

/**
 * `facts` with what the passes hand back of a function taken down, not done: a compile numbers the
 * inline caches, sends the advisories and settles the loops' verdicts in its functions' order, and
 * threads finish in none. `said(fn)`, run on each function, answers it: whether a loop of it was
 * lifted, how many caches it asked for (named `@1`, `@2`, … in its tree), its advisories and verdicts.
 */
export const takingDown = (facts) => {
  let out = null
  // (read through to `facts`: under the facts guard of a debug run each read is held to its step's entry)
  const mine = Object.create(facts, Object.getOwnPropertyDescriptors({
    vectorized: { add: () => { out.lifted = true } },
    icSite: () => `@${++out.sites}`,
    warn: (...advisory) => { out.warns.push(advisory) },
    loopVerdicts: null,
  }))
  return (fn, run) => {
    out = { lifted: false, sites: 0, warns: [], verdicts: null }
    if (facts.loopVerdicts) mine.loopVerdicts = out.verdicts = new Map()
    run(fn, mine)
    return out
  }
}

export const SECTIONS = {
  func: (start, links) => {
    // (a field's kind and its carrier, asked of the summary ahead for every layout a name has: optimize/devirt.js)
    const asked = (i) => start.fields && ((sid, prop) => start.fields.get(prop)?.get(sid)?.[i])
    const saidOf = takingDown({ ...start.facts, effects: start.effects && effectsOf(start.effects), loweringLinks: links, fieldKind: asked(0), slotBits: asked(1), loopVerdicts: start.loopVerdicts })
    const run = (fn, facts) => optimizeFunc(fn, start.cfg, facts)
    return (fns) => [fns, fns.map(fn => saidOf(fn, run))]
  },
  tail: (start) => {
    const stretch = tailStretch(start)
    return (fns) => [stretch(fns), null]
  },
  watr: (start) => {
    const through = runOf(start)
    return (fns) => [fns.map(through), null]
  },
}
