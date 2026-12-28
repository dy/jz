/**
 * A runtime function's pass through the function stage, once a process.
 *
 * A program of twenty lines that compares two values and prints the difference links 170
 * functions of the runtime, and every compile ran each of them through the sixty passes of the
 * function stage again: four fifths of the stage's time, a fifth of the compile's, for functions
 * whose text is the same in every program that links them. The stage's result for one is kept
 * and handed to the next compile that brings the same text and would answer the stage the same.
 *
 * What the stage reads of a compile it reads through `facts` (optimize-module.js `passFacts`)
 * and the level's flags; no pass of it reads the compile's state another way. So a function is
 * run with both behind a recorder: each value read (a flag of the level, an answer of the
 * effects summary for a call it holds, a global's record) is kept with the path that read it. A
 * later compile takes the kept result where the function comes with the same text and every
 * kept read answers the same of its own facts and flags; one read differing, the function is
 * run and its result kept beside (WAYS results a text, for the ways compiles answer). The flags
 * are read, not compared whole: a level that differs in a flag no step of the stage asks of
 * this function (a pass of the tail turned off by a test) takes the same result. It matters:
 * the summary says of `__to_num` that it may write a header in some programs and not in others,
 * and a function that calls it is then another function to the stage. A read the recorder cannot ask again (a walk over a whole table, a node for an
 * argument that answered anything but nothing) keeps nothing for that function. What a pass
 * hands back is replayed, the function's name among the lifted ones; a pass that spoke (an
 * advisory, a site's cache, a verdict) keeps nothing either.
 *
 * The host's alone: the recorder is a Proxy, which a hosted compile has not, and there a
 * compile's garbage dies with its phases (`fleeting`), so a tree kept past the phase that made it
 * would be freed under the table. Under JZ_DEBUG_INVARIANTS every kept result taken is made
 * again and compared: a pass that reads the compile past `facts` fails there by name.
 *
 * @module optimize/stage-memo
 */
import { DBG_INVARIANTS } from '../debug.js'
import { nodeKey } from '../ast.js'

// (the guard is the compiler's own: hosted, `Proxy` is no name, the test folds and the arm is not compiled)
const keeper = typeof Proxy === 'undefined' ? null : (() => {
  const isArr = Array.isArray
  // the functions kept over every level's table, past which the tables are dropped whole; the results a text
  const LIMIT = 4096, WAYS = 8
  let table = new Map(), kept = 0
  // watr's store of its own kept runs (its `kept` option): the same functions, further down the pipeline
  const watr = new Map()
  // (what the keeper did, for a test of it: results taken, kept, and functions it could keep nothing of)
  const count = { taken: 0, kept: 0, open: 0 }

  // what a pass hands back through `facts`, not a read
  const OUT = new Set(['vectorized', 'loopVerdicts', 'warn', 'icSite'])
  const plain = (v) => v === null || v === undefined || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string'

  /** A node with every property its nodes carry (the marks the emitter and the passes leave beside the elements). */
  const copy = (n) => {
    if (!isArr(n)) return n
    const out = new Array(n.length)
    for (let i = 0; i < n.length; i++) out[i] = copy(n[i])
    const keys = Object.keys(n)
    for (let i = n.length; i < keys.length; i++) out[keys[i]] = n[keys[i]]
    return out
  }
  // (a text of the tree and of its marks: two functions of one text are one function to the stage)
  const marksOf = (n, out) => {
    if (!isArr(n)) return out
    const keys = Object.keys(n)
    // (a mark that is no plain value, list or set of them has no text: the function then has none, and nothing is kept)
    for (let i = n.length; i < keys.length; i++) { const said = say(n[keys[i]], true); if (said == null) throw new Error('a mark of no text'); out.push(keys[i], said) }
    out.push(n.length)
    for (let i = 0; i < n.length; i++) marksOf(n[i], out)
    return out
  }
  const textOf = (fn) => { try { return nodeKey(fn) + '\u0001' + marksOf(fn, []).join(',') } catch { return null } }

  // an answer as a value two compiles can compare: a plain value, and of a call a list or a set of them too (a table
  // read as a property is asked its own questions); null where it is neither
  const say = (v, called) => {
    if (plain(v)) return typeof v + ':' + String(v)
    if (!called) return null
    if (v instanceof Set) { const a = [...v]; return a.every(plain) ? 'set:' + a.map(String).sort().join('|') : null }
    if (isArr(v)) return v.every(plain) ? 'list:' + v.map(String).join('|') : null
    return null
  }

  /** `root` (the facts, or the flags: `of`) behind a recorder: `reads` takes each [of, path, answer], `st.open` is set
   *  where a read cannot be asked again. */
  const FACTS = 0, FLAGS = 1
  const recorder = (root, reads, st, of) => {
    const wrap = (obj, path) => new Proxy(obj, {
      get(target, prop) {
        // (a symbol that is no walk is a wrapper's own mark, test/_facts-guard.js: the recorder has none, and stays in the chain)
        if (typeof prop === 'symbol' && prop !== Symbol.iterator && prop !== Symbol.asyncIterator && prop !== Symbol.toPrimitive && prop !== Symbol.toStringTag) return undefined
        const v = target[prop]
        // (a walk over the whole of a table is no question a later compile can be asked)
        if (typeof prop === 'symbol') { st.open = true; return typeof v === 'function' ? v.bind(target) : v }
        if (of === FACTS && path.length === 0 && OUT.has(prop)) return handed(prop, v)
        if (typeof v === 'function') return (...args) => {
          const out = v.apply(target, args)
          // (a table asked by a node of the function: nothing, for a tree no emitter made)
          if (!args.every(plain)) { if (out !== undefined && out !== false && out !== null) st.open = true; return out }
          return answer(out, [...path, prop, args], true)
        }
        return answer(v, [...path, prop], false)
      },
      set(target, prop, value) { st.open = true; target[prop] = value; return true },
      // (the facts' own names are every compile's)
      has(target, prop) { if (path.length) st.open = true; return prop in target },
      ownKeys(target) { st.open = true; return [...Object.getOwnPropertyNames(target), ...Object.getOwnPropertySymbols(target)] },
      // (a wrapper around this one asks the facts' own descriptors as it reads: no read of a pass's)
      getOwnPropertyDescriptor(target, prop) { if (path.length) st.open = true; return Object.getOwnPropertyDescriptor(target, prop) },
    })
    const answer = (v, path, called) => {
      const said = say(v, called)
      if (said != null) { reads.push([of, path, said]); return v }
      if (v !== null && typeof v === 'object') { reads.push([of, path, 'object']); return wrap(v, path) }
      st.open = true
      return v
    }
    // what the stage hands back: a lifted function's name kept for the replay, anything else spoken
    const handed = (prop, v) => {
      if (v == null) return v
      if (prop === 'vectorized') return { add: (name) => { st.lifted = true; v.add(name); return v }, has: (name) => { st.open = true; return v.has(name) } }
      if (typeof v === 'function') return (...args) => { st.open = true; return v(...args) }
      // (a table of verdicts: spoken to by whatever touches it)
      return new Proxy(v, { get(target, p) { st.open = true; const x = target[p]; return typeof x === 'function' ? x.bind(target) : x } })
    }
    return wrap(root, [])
  }

  // a kept read asked of this compile's facts or flags: the same answer, or not
  const holds = (facts, cfg, [of, path, said]) => {
    let at = of === FLAGS ? cfg : facts, self = null
    for (const step of path) {
      if (at === null || at === undefined) return false
      if (isArr(step)) { if (typeof at !== 'function') return false; at = at.apply(self, step) } else { self = at; at = at[step] }
    }
    return said === 'object' ? at !== null && typeof at === 'object' : say(at, isArr(path[path.length - 1])) === said
  }

  const at = (cfg) => {
    return (fn, facts, run) => {
      const text = textOf(fn)
      if (text == null) return false
      // (the results kept for this text, one for each way the compiles so far answered its reads)
      const hit = table.get(text)?.find(e => e.reads.every(r => holds(facts, cfg, r)))
      if (hit) {
        count.taken++
        if (DBG_INVARIANTS) {
          const again = copy(fn)
          run(again, facts, cfg)
          if (textOf(again) !== hit.text) throw new Error(`[stage memo] ${fn[1]}: the kept result is not what the stage makes of it here: a pass read the compile past its facts`)
        }
        const out = copy(hit.out)
        fn.length = 0
        for (let i = 0; i < out.length; i++) fn.push(out[i])
        const keys = Object.keys(out)
        for (let i = out.length; i < keys.length; i++) fn[keys[i]] = out[keys[i]]
        if (hit.lifted && typeof fn[1] === 'string') facts.vectorized?.add(fn[1])
        return true
      }
      const reads = [], st = { open: false, lifted: false }
      run(fn, recorder(facts, reads, st, FACTS), recorder(cfg, reads, st, FLAGS))
      if (st.open) { count.open++; return true }
      count.kept++
      if (++kept > LIMIT) { table = new Map(); kept = 1 }
      const entry = { reads, out: copy(fn), text: DBG_INVARIANTS ? textOf(fn) : null, lifted: st.lifted }
      const list = table.get(text)
      if (!list) table.set(text, [entry]); else { if (list.length >= WAYS) list.shift(); list.push(entry) }
      return true
    }
  }
  return { at, count, watr }
})()

/**
 * The stage's keeper for one compile at the flags `cfg`: `(fn, facts, run) => boolean`, true where
 * it put the kept result in `fn` or ran `run(fn, facts, cfg)` itself, each behind its recorder, and
 * kept what came; null where a compile keeps nothing past itself (`fleeting`), has no flags to
 * read, or has the flag `stageMemo` off.
 */
export const stageMemo = (cfg, fleeting) => keeper === null || fleeting || cfg === null || typeof cfg !== 'object' || cfg.stageMemo === false ? null : keeper.at(cfg)

/**
 * The store watr's optimizer keeps its per-function runs in from compile to compile (its `kept`
 * option; src/optimize/watr-tail.js hands it over), under the stage keeper's terms: null where
 * a compile keeps nothing past itself. (The terms are written out again, not shared: hosted,
 * `keeper` is null to the compiler, and each test of it folds where it stands.)
 */
export const watrKept = (cfg, fleeting) => keeper === null || fleeting || cfg === null || typeof cfg !== 'object' || cfg.stageMemo === false ? null : keeper.watr

/** What the keeper has done in this process (`{ taken, kept, open }`), or null where there is none. */
export const stageMemoCount = () => keeper === null ? null : keeper.count

/** What watr has done with its store in this process (`[entries, taken, made]`): null where there is none, or the
 *  installed watr keeps nothing. */
export const watrKeptCount = () => keeper === null ? null : keeper.watr.get('') ?? null
