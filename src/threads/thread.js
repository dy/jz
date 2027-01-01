/**
 * A thread of a compile (pool.js starts it): takes a section's facts, then batches of functions,
 * and answers each batch with the functions as the section leaves them.
 *
 * @module threads/thread
 */
import { writer, reader } from './wire.js'
import { SECTIONS } from './sections.js'

const { port, signal } = process.getBuiltinModule('node:worker_threads').workerData
// An instruction's name as the passes' own sources hold it: a string that came in a message is a copy of it, and a
// comparison of the two reads their letters.
const interned = (s) => Object.keys({ [s]: 0 })[0]
const strings = [], read = reader(strings), out = writer()
let sent = 0, section = null, links = null

const answer = (message, moved) => { port.postMessage(message, moved); Atomics.add(signal, 0, 1); Atomics.notify(signal, 0) }

port.on('message', ({ section: kind, start, batch, words, fresh }) => {
  try {
    if (kind) { links = new WeakMap(); section = SECTIONS[kind](start, links); return }
    for (const s of fresh) strings.push(interned(s))
    const [roots, said] = section(read(words, links)), back = out.write(roots), news = out.strings.slice(sent)
    sent = out.strings.length
    answer({ batch, words: back, fresh: news, said }, [back.buffer])
  } catch (e) { answer({ batch, failed: String(e?.stack ?? e) }) }
})
answer({ ready: true })
