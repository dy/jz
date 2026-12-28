// Names the host or the language gives: asked of the host (`typeof process`), the module's own under the same name,
// the host's `process.nextTick`, a library's stand-in for a global.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onWasi, onKernel } from './_matrix.js'
import { compile, jz, oracle } from './util.js'

const agree = (sources) => () => { for (const src of sources) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `at ${optimize} of ${src}`) }

test('host names: `typeof` of a global is the host\'s', () => {
  if (onKernel()) return   // (a build that takes no import settles them)
  const src = `let u, n = 5
export let a = () => typeof process
export let b = () => typeof process < "u"
export let c = () => typeof process > "u"
export let d = () => typeof process !== "undefined"
export let e = () => typeof window < "u"
export let f = () => typeof u < "u"
export let g = (x) => typeof x < "u"
export let h = () => typeof n < "u"
export let i = () => typeof globalThis < "u"
export let j = () => { const s = typeof process; return s < "u" }
export let k = () => typeof fetch < "u"
export let all = () => [a, b, c, d, e, f, () => g(3), h, i, j, k].map(x => x()).join(' ')`
  const wasi = onWasi() ? 'undefined' : null
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports
    if (wasi) is(got.a(), wasi)
    else is(got.all(), oracle(src).all(), `at ${optimize}`)
  }
})

// A function above the declaration is prepared before it: the name is the module's all the same.
test('host names: a module\'s own under a name of the language', agree([
  `function load() { return typeof fs + (fs ? fs.x : 'none') }\nvar fs = { x: 1 }\nexport let f = () => load()`,
  `const top = () => Math.max(3, 4)\nconst Math = { max: (a, b) => a * b }\nexport let f = () => top()`,
  `const make = () => new Map(3).v\nclass Map { constructor(x) { this.v = x } }\nexport let f = () => make()`,
  `const now = () => performance.now()\nconst performance = { now: () => 5 }\nexport let f = () => now()`,
  `const g = (s) => parseInt(s)\nlet parseInt = (s) => s + '!'\nexport let f = () => g('7')`,
  `const g = () => new Event(4).go() + new Late(2).go()\nclass Event { constructor(x) { this.v = x } go() { return this.v + 1 } static k = 3 }\nclass Late extends Event { go() { return super.go() * 2 + Event.k } }\nexport let f = () => g()`,
  `const g = (x) => x instanceof Set\nclass Set { constructor(x) { this.v = x } }\nexport let f = () => g(new Set(1)) + '|' + g({})`,
  `function URL(x) { return { x } }\nfunction RegExp(x) { return { x } }\nexport let f = () => new URL('u').x + RegExp('r').x + new RegExp('s').x`,
]))

test('host names: an export keeps the name its declaration has', () => {
  const src = `const g = () => Map(2)\nexport const Map = (x) => x * 3\nconst fs = 4, h = () => fs\nexport { fs, g, h }`
  const got = jz(src).exports, want = oracle(src)
  is([got.Map(5), got.g(), got.h()], [want.Map(5), want.g(), want.h()])
})

test('host names: a stand-in for a global, a URL the run gives', () => {
  if (onWasi() || onKernel()) return   // (`performance`, `Buffer` and `URL` of the JavaScript host)
  agree([
    `const m = () => new Map([[1, 2]]).get(1)\nconst Map = globalThis.Map\nexport let f = () => m()`,
    `const now = typeof performance < "u" && performance && typeof performance.now === "function" ? function () { return performance.now() } : function () { return Date.now() }
export let f = () => now() > 0`,
    `globalThis.Buffer = globalThis.Buffer || 5
export let f = () => Buffer.from('ab').toString('hex')`,
    `const h = (e) => { try { return new URL("http://" + e).hostname } catch (t) { return null } }
export let f = () => [h('a.com:80/x'), h('::'), new URL('/p?q=1', 'https://b.org/z').href]`,
  ])()
})

// `process.nextTick` under the names a library reaches it by: ahead of the promises' callbacks, its arguments as they are.
test('host names: `process.nextTick`', async () => {
  if (onWasi() || onKernel()) return
  const src = `const log = [], r = process, own = { nextTick(f, a) { log.push('own'); f(a) } }
class S { constructor(n) { this.n = n; this.list = [] } emit(k, v) { this.list.push(k + v); log.push(this.n + k + v) } go(p) { p.nextTick(end, this, 1) } }
function end(s, v) { s.emit('end', v); s.done = true }
export let start = () => {
  const s = new S('s')
  Promise.resolve().then(() => { log.push('job1'); process.nextTick((x) => { log.push('late' + x) }, 7) }).then(() => log.push('job2'))
  queueMicrotask(() => log.push('micro')); r.nextTick(end, s, 5)
  process.nextTick(() => { log.push('t1'); process.nextTick(() => log.push('t1b')) }); own.nextTick((x) => log.push('o' + x), 3); s.go(r)
  setTimeout(() => { log.push('timer'); r.nextTick(() => log.push('aft')); Promise.resolve().then(() => log.push('job3')) }, 5)
  return log.length
}
export let get = () => log.join(' ')`
  // (from a timer's turn, where the ticks run ahead of the jobs)
  const turn = async (m) => {
    const made = await new Promise(r => setTimeout(() => r(m.start()), 1))
    for (let i = 0; i < 400 && !(m.get().includes('aft') && m.get().includes('job3')); i++) await new Promise(r => setTimeout(r, 5))
    return made + ' ' + m.get()
  }
  const want = await turn(oracle(src))
  for (const optimize of levels(0, 2, 3)) is(await turn(jz(src, { optimize }).exports), want, `at ${optimize}`)
})
