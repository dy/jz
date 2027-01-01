/**
 * A large program's functions over the machine's cores.
 *
 * Most of a compile's time goes to work that reads and writes one function at a time: the function
 * stage (src/optimize/driver.js), the tail's steps marked `own` (src/optimize/pass-table.js) and
 * most of watr's passes.
 * In a program past LIMITS.least nodes those functions go out in batches, the largest first to
 * threads, the smallest done on the compile's own, and each comes back in its own place; the
 * compile then waits for the last, as a call does. The bytes are the ones a single thread makes: a
 * section's facts are fixed before its first function, and what a function says of itself is taken
 * down and done in the functions' order (sections.js `takingDown`).
 *
 * Node's alone: a browser's page may not wait, and a compiler built by itself has no threads. Where
 * a host refuses them (`--permission`) or one does not start, the compile does the functions, as it
 * does a batch a thread fails on or never answers. `JZ_THREADS` says how many beside the compile's
 * own, 0 for none.
 *
 * @module threads/pool
 */
import { DBG_INVARIANTS } from '../debug.js'
import { writer, reader } from './wire.js'
import { SECTIONS, COPIED, takingDown } from './sections.js'
import { takesFact } from '../optimize/driver.js'

const isArr = Array.isArray
/**
 * The nodes past which a section goes to threads, those of a batch, and how many milliseconds the compile waits for one
 * once nothing else is left. (Measured on an M4, a build over three threads from the first node on: a program of 20,000
 * nodes takes 8% longer, one of 36,000 a tenth less, one of 136,000 a third less.) For test/threads.js: whether the
 * compile's own thread takes batches, and the threads' file.
 */
export const LIMITS = { least: 50000, batch: 6000, answer: 300000, own: true, file: null }
const MOST = 7

const node = typeof process !== 'undefined' && process.versions?.node && !process.versions.bun && typeof Deno === 'undefined' && process.getBuiltinModule ? process.getBuiltinModule : null
const sizeOf = (n) => { let c = 1; for (let i = 0; i < n.length; i++) if (isArr(n[i])) c += sizeOf(n[i]); return c }

/** How many threads this host gives a compile beside its own. */
const count = () => {
  // (asked of the host each time: a page or a test may have taken `process` away since this file was read)
  const asked = node && globalThis.process?.env?.JZ_THREADS
  return !node ? 0 : asked ? Math.max(0, asked | 0) : Math.min(MOST, node('node:os').availableParallelism() - 1)
}

/** The thread's own file: beside this one or, from a one-file build, in the package's sources; null where neither stands. */
const entry = () => {
  const { existsSync } = node('node:fs')
  // (each path a value, not written in the URL: a bundler takes one written there for a file of the page)
  return ['./thread.js', '../src/threads/thread.js'].map(path => new URL(path, import.meta.url)).find(existsSync) ?? null
}

/** `n` threads and what goes between them and the compile. */
const open = (n, file) => {
  const { Worker, MessageChannel, receiveMessageOnPort } = node('node:worker_threads')
  const signal = new Int32Array(new SharedArrayBuffer(4)), out = writer()
  const threads = Array.from({ length: n }, () => {
    const { port1, port2 } = new MessageChannel(), strings = []
    // (none of the flags the compile's process was started with: `--input-type` alone fails a file)
    const worker = new Worker(file, { workerData: { port: port2, signal }, transferList: [port2], execArgv: [] })
    // (one that does not start takes no batch: its error is told after the compile, to nobody)
    worker.on('error', () => {})
    worker.unref()
    port1.unref()
    return { worker, port: port1, strings, read: reader(strings), sent: 0, held: 0, ready: false }
  })
  let lost = false

  /**
   * `fns` through the section `kind` with the facts `start`, each function left as the section leaves it; what was said
   * of each, in order, or null. The threads take the largest first as each is ready, the compile's own does `meanwhile()`,
   * false once nothing of it is left, then the smallest.
   */
  const run = (kind, start, fns, links, meanwhile) => {
    const sized = fns.map((fn, i) => ({ fn, i, size: sizeOf(fn) })).sort((a, b) => b.size - a.size), batches = []
    for (let k = 0; k < sized.length;) {
      const batch = []
      for (let size = 0; k < sized.length && (size === 0 || size + sized[k].size <= LIMITS.batch); k++) { size += sized[k].size; batch.push(sized[k]) }
      batches.push(batch)
    }
    const said = new Array(fns.length).fill(null), done = new Uint8Array(batches.length)
    let next = 0, end = batches.length, left = batches.length, section = null
    const settle = (at, [roots, told]) => {
      batches[at].forEach(({ fn, i }, k) => { if (roots[k] !== fn) put(fn, roots[k]); if (told) said[i] = told[k] })
      done[at] = 1
      left--
    }
    const here = (at) => settle(at, (section ??= SECTIONS[kind](start, links))(batches[at].map(b => b.fn)))
    const give = (t) => {
      // (two at a time: the second is there when the first is done)
      for (; t.ready && t.held < 2 && next < end; t.held++) {
        const at = next++, words = out.write(batches[at].map(b => b.fn), links), fresh = out.strings.slice(t.sent)
        t.sent = out.strings.length
        t.port.postMessage({ batch: at, words, fresh }, [words.buffer])
      }
    }
    const hear = (t, m) => {
      if (m.ready) { t.ready = true; return }
      t.held--
      if (m.failed) {
        if (DBG_INVARIANTS) throw new Error(`threads: ${m.failed}`)
        here(m.batch)
        return
      }
      for (const s of m.fresh) t.strings.push(out.known(s) ?? s)
      settle(m.batch, [t.read(m.words), m.said])
    }
    for (const t of threads) { t.held = 0; t.port.postMessage({ section: kind, start }) }
    let more = true
    while (left > 0) {
      const seen = Atomics.load(signal, 0)
      for (const t of threads) { for (let m; (m = receiveMessageOnPort(t.port)?.message);) hear(t, m); give(t) }
      if (more) more = meanwhile()
      else if (next < end && LIMITS.own) here(--end)
      else if (left > 0 && Atomics.wait(signal, 0, seen, LIMITS.answer) === 'timed-out') {
        if (DBG_INVARIANTS) throw new Error('threads: no answer')
        // (a thread never heard of again changed nothing of what it was given)
        for (let at = 0; at < batches.length; at++) if (!done[at]) here(at)
        lost = true
      }
    }
    while (more) more = meanwhile()
    return said
  }
  return { run, lost: () => lost, close: () => { for (const t of threads) { t.port.close(); t.worker.terminate() } } }
}

// `fn` made the function `tree`, its marks with it.
const put = (fn, tree) => {
  fn.length = 0
  for (const mark of Object.keys(fn)) if (typeof fn[mark] !== 'function') delete fn[mark]
  for (const c of tree) fn.push(c)
  const keys = Object.keys(tree)
  for (let i = tree.length; i < keys.length; i++) fn[keys[i]] = tree[keys[i]]
}

// A cache's two globals take the site's number in the program (`site` by the function's own, sections.js `takingDown`).
const CACHE = /^(\$__ic_(?:hi|slot))@(\d+)$/
const number = (n, site) => {
  if (n[0] === 'global.get' || n[0] === 'global.set') { const m = CACHE.exec(n[1]); if (m) n[1] = m[1] + site[m[2] - 1] }
  for (let i = 1; i < n.length; i++) if (isArr(n[i])) number(n[i], site)
}

/**
 * The threads of one compile, started where a section first is worth them, or null where the host
 * gives none. Each of `funcs`, `tail` and `watr` answers whether it did the section: where it did not, the
 * compile does.
 */
export const threads = () => {
  const n = count(), file = n ? LIMITS.file ?? entry() : null
  if (!file) return null
  let pool = null, off = false
  const close = () => { pool?.close(); pool = null }
  const over = (kind, start, fns, links = null, meanwhile = () => false) => {
    // (a host without leave to start one)
    try { pool ??= open(n, file) } catch (e) { if (DBG_INVARIANTS) throw e; off = true; return null }
    const said = pool.run(kind, start, fns, links, meanwhile)
    if (pool.lost()) { off = true; close() }
    return said
  }
  const worth = (fns) => { if (off) return false; let size = 0; for (const fn of fns) if ((size += sizeOf(fn)) >= LIMITS.least) return true; return false }

  return {
    /**
     * The function stage over `fns`. The compile's own thread takes those `here` names (the runtime's, which it keeps from
     * compile to compile) and a dispatch over a constant table with the table's arrows, each read as the one before it
     * left it (optimize/devirt.js devirtConstFnArrayCalls), in their order, by `run(fn, facts)`.
     */
    funcs: (fns, cfg, facts, here, run) => {
      const arms = new Set()
      for (const list of facts.constFnArrays?.values() ?? []) for (const c of list) arms.add('$' + c.name)
      const dispatches = (n) => n.dvArr !== undefined || n.some(c => isArr(c) && dispatches(c))
      const mine = [], theirs = []
      fns.forEach((fn, i) => (here(fn) || arms.size && (arms.has(fn[1]) || dispatches(fn)) ? mine : theirs).push(i))
      if (!worth(theirs.map(i => fns[i]))) return false
      const copied = {}, saidOf = takingDown(facts), told = new Array(fns.length)
      for (const k of COPIED) copied[k] = facts[k]
      const fields = facts.fieldKind && facts.slotBits && new Map([...facts.schemasByProp].map(([prop, at]) => [prop, new Map(at.map(({ id }) => [id, [facts.fieldKind(id, prop), facts.slotBits(id, prop)]]))]))
      let k = 0
      const said = over('func', { cfg, facts: copied, effects: takesFact(cfg, 'effects') ? facts.effects.tables() : null, fields, loopVerdicts: !!facts.loopVerdicts }, theirs.map(i => fns[i]), facts.loweringLinks,
        () => k < mine.length && (told[mine[k]] = saidOf(fns[mine[k++]], run), true))
      if (!said) return false
      theirs.forEach((i, j) => { told[i] = said[j] })
      for (let i = 0; i < fns.length; i++) {
        const fn = fns[i], { lifted, sites, warns, verdicts } = told[i]
        if (sites) { const site = []; while (site.length < sites) site.push(facts.icSite()); number(fn, site) }
        if (lifted) facts.vectorized.add(fn[1])
        for (const advisory of warns) facts.warn(...advisory)
        // (a loop some copy of which lifted is a lifted one, whatever its other copies met: optimize/vectorize/index.js)
        if (verdicts) for (const [loop, v] of verdicts) if (v.lifted || !facts.loopVerdicts.has(loop)) facts.loopVerdicts.set(loop, v)
      }
      return true
    },
    /** A stretch of the tail's steps over `fns`, `start()` its facts (optimize/watr-tail.js tailStretch). */
    tail: (fns, start) => worth(fns) && over('tail', start(), fns) !== null,
    /** A run of watr's passes over `fns` (its `apart`), `meanwhile()` what it does here. */
    watr: (run, fns, meanwhile) => worth(fns) && over('watr', run, fns, null, meanwhile) !== null,
    close,
  }
}
