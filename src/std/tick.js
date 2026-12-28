/**
 * `jz:tick` – Node's `process.nextTick` in the program's own turn (jzify/transform.js: a call `x.nextTick(f, ...args)`
 * of a program that names `process`).
 *
 * The functions given it run ahead of the promise jobs, and those a job gives it once no job is left, as Node's
 * processTicksAndRejections orders them; each is called with its arguments, which the host never sees: handed out
 * and back they would be the host's copies. The queue is a job of `jz:async`'s, so it drains at the same boundaries.
 *
 * @module std/tick
 */
export default `
import { __mt, __mh, __job } from 'jz:async'
let ticks = [], next = 0, due = false
let run = () => {
  try {
    while (next < ticks.length) {
      let f = ticks[next], a = ticks[next + 1]
      next += 2
      f(...a)
    }
    ticks.length = 0
    next = 0
    due = false
  } finally { if (due) __job(run, 0, undefined) }
}
// (behind the jobs there are, and those they queue)
let late = () => { if (__mh < __mt.length) __job(late, 0, undefined); else run() }
// \`own\`: whether \`p\`, the value whose \`nextTick\` is called, is the host's process
export let __tick = (own, p, f, a) => {
  if (!own) return p.nextTick(f, ...a)
  if (typeof f !== 'function') throw new TypeError('The "callback" argument must be of type function')
  ticks.push(f, a)
  if (due) return
  due = true
  if (__mh > 0) __job(late, 0, undefined)
  else __mt.unshift(run, 0, undefined)
}
`
