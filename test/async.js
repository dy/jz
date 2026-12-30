// async/await v1 (plain-jz promise runtime on the generator machinery):
// `async fn` lowers to (a, b) => (function* (a, b){ body })(a, b), a machine driving
// itself, an await suspending it as a yield does;
// promises are fixed-shape objects with then/catch/finally closure props; the
// microtask queue drains at host boundaries (export return, timer tick) and
// the interop wrapper adopts promise-shaped returns into HOST Promises —
// pending ones settle from the after-tick sweep. Pay-per-use: sync programs
// never link any of it. try/catch across await routes the rejection to the catch.
// Divergences (documented): job ordering is per-drain-cycle; no unhandled-
// rejection reporting.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { batch, oracle, jz, compile } from './util.js'
import { onWasi, onKernel, levels, belowOpt, ownedLevels } from './_matrix.js'
import { parse } from '../src/parse.js'
import jzify from '../jzify/index.js'

const val = async (src, ...args) => {
  const r = jz(src).exports.f(...args)
  ok(r instanceof Promise, 'async export adopts into a host Promise')
  return r
}

// Batch several standalone `export let f = <arrow>` programs (no module-level
// state, no shared names) into ONE compiled module — one compile instead of
// one per program. Each thunk calls its own export and asserts the same
// Promise-adoption check `val` makes, ready to be awaited.
const valAll = (arrows) => batch(arrows).map(f => () => {
  const r = f()
  ok(r instanceof Promise, 'async export adopts into a host Promise')
  return r
})

test('async: named expressions preserve immutable self bindings', async () => {
  for (const generator of [false, true]) {
    const { f } = jz(`export async function f() {
      let name = 'outside', read, write, effects = 0
      const fn = async function${generator ? '*' : ''} name() {
        await 0
        read = () => name
        write = () => name = (effects++, 7)
      }
      ${generator ? 'await fn().next()' : 'await fn()'}
      const value = write()
      return [read() === fn, name, value, effects]
    }`).exports
    is(await f(), [true, 'outside', 7, 1])
    is(await f(), [true, 'outside', 7, 1])
  }
})

test('async: escaped promise handlers keep callback argument identity', async () => {
  const source = `const same = (a, b) => {
    if (a === b) return a !== 0 || 1 / a === 1 / b
    return a !== a && b !== b
  }
  var check = x => x
  check.same = (a, b) => { if (!same(a, b)) throw 'identity lost' }
  export function f() {
    check.same(1, 1)
    return Promise.resolve(true).then(value => {
      check.same(value, true)
      check.same(undefined, undefined)
      return typeof value
    })
  }`
  const { f } = jz(source).exports
  is(await f(), 'boolean')
  is(await f(), 'boolean', 'another drain preserves the same callback contract')
})

test('async: parameter initialization rejects instead of throwing synchronously', async () => {
  const { f } = jz(`const fail = () => { throw 'default' }
    async function work(x = fail()) { return x }
    export function f(provided) {
      let p
      try { p = provided ? work(7) : work() } catch (e) { return 'sync:' + e }
      return p.then(v => 'ok:' + v, e => 'rejected:' + e)
    }`).exports
  for (const [input, expected] of [[0, 'rejected:default'], [0, 'rejected:default'], [1, 'ok:7'], [0, 'rejected:default']])
    is(await f(input), expected)
  is(await val(`export async function f() { async function work({x}) { return x }; try { await work(null) } catch (e) { return 'caught' } }`), 'caught')
})

test('async: settled and pending reactions share FIFO ordering', async () => {
  const { f } = jz(`export async function f() {
    const actual = []
    let calls = 0
    const thenable = { then: resolve => resolve(++calls) }
    async function trigger() {
      actual.push('await:' + await thenable)
      actual.push('await:' + await thenable)
    }
    const done = trigger()
    new Promise(resolve => { actual.push('promise:1'); resolve() })
      .then(() => { actual.push('promise:2') })
      .then(() => { actual.push('promise:3') })
      .then(() => { actual.push('promise:4') })
    await done
    return actual.join(',')
  }`).exports
  for (let i = 0; i < 2; i++) is(await f(), 'promise:1,promise:2,await:1,promise:3,promise:4,await:2')
})

test('async: completes synchronously to a settled host Promise', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`async function g(x) { return x * 2 } export let f = () => g(21)`), 42)
})

test('async: await chains through async callees', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`async function a() { return 7 }
                async function b() { let v = await a(); return v * 3 }
                export let f = () => b()`), 21)
  is(await val(`async function g() { let a = await 5; let b = await (a + 1); return b * 2 }
                export let f = () => g()`), 12)
})

test('async: then/catch/finally chains', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`async function g() { return 4 } export let f = () => g().then((v) => v + 1).then((v) => v * 10)`), 50)
  is(await val(`async function g() { throw 'boom' } export let f = () => g().catch((e) => 'caught:' + e)`), 'caught:boom')
  is(await val(`let log = ''
                async function g() { return 3 }
                export let f = () => g().finally(() => { log += 'F' }).then((v) => '' + v + log)`), '3F')
})

test('async: rejection propagates through await', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`async function bad() { throw 'E' }
                async function g() { let v = await bad(); return v }
                export let f = () => g().catch((e) => 'got:' + e)`), 'got:E')
})

test('async: Promise API — resolve/reject/all/race, executor', async () => {
  if (onWasi() || onKernel()) return
  const [c0, c1, c3, c4] = valAll([
    `() => Promise.resolve(2).then((v) => v + 40)`,
    `() => Promise.reject('R').catch((e) => 'c:' + e)`,
    `() => Promise.race([Promise.resolve('fast'), new Promise(() => 0)])`,
    `() => new Promise((res) => res(9)).then((v) => v + 1)`,
  ])
  is(await c0(), 42)
  is(await c1(), 'c:R')
  is(await val(`async function a() { return 1 }
                export let f = () => Promise.all([a(), Promise.resolve(2), 3]).then((vs) => vs.join('-'))`), '1-2-3')
  is(await c3(), 'fast')
  is(await c4(), 10)
})

test('async: arrows and expressions', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`let g = async (x) => { let v = await x; return v + 1 }
                export let f = () => g(41)`), 42)
  is(await val(`let g = async function (x) { return x + 1 }
                export let f = () => g(1).then((v) => v * 2)`), 4)
})

test('async: pending export parks on wasm timers, host Promise settles', async () => {
  if (onWasi() || onKernel()) return
  const src = `
    let sleep = (ms) => new Promise((res) => setTimeout(() => res(ms), ms))
    async function work() { let a = await sleep(8); let b = await sleep(4); return a + b }
    export let f = () => work()`
  is(await val(src), 12)
})

// try/catch across an await: the machine's try regions route an awaited
// rejection (and a throw after the await) to the catch; a fulfilled await
// continues past it; the catch's own await works; a `finally` that awaits
// stays out with a precise message.
test('async: try/catch across await routes the rejection to the catch', async () => {
  if (onWasi() || onKernel()) return
  const src = `
    const fail = async (n) => { if (n > 2) throw 42; return n * 10 }
    const tag = async (v) => v + 1000
    export let f = async (n) => {
      let out = 0
      try { out = await fail(n); out += 1; if (n === 2) throw 5 } catch (e) { out = await tag(e) }
      return out * 1000 + n
    }`
  // Same program, three arguments — compile once, call three times.
  const { exports } = jz(src)
  const call = (n) => {
    const r = exports.f(n)
    ok(r instanceof Promise, 'async export adopts into a host Promise')
    return r
  }
  is(await call(1), 11001)
  is(await call(5), 1042005)
  is(await call(2), 1005002)
})

test('async: destructuring declarations across an await', async () => {
  if (onWasi() || onKernel()) return
  const src = `
    const get = async (n) => ({ a: n, b: n * 2, arr: [7, 8, 9] })
    export let f = async (n) => {
      let { a, b: c, d = 5 } = await get(n)
      const { arr: [x, , y, ...rest] } = await get(n)
      return a + c * 10 + d * 100 + x * 1000 + y * 10000 + rest.length * 100000
    }`
  is(await val(src, 3), 97563)
})

// Each export answers, once settled, what Node's does.
const agreeAsync = async (source) => {
  const expected = oracle(source), actual = jz(source).exports
  for (const name of Object.keys(expected)) is(await actual[name](), await expected[name](), name)
}

test('async: a finally that awaits runs for every completion', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    async function g(x) { try { await 1; if (x) throw 'E'; log += 't'; return 'r' } catch (e) { log += e } finally { await 2; log += 'f' } return 'n' }
    export async function passes() { log = ''; return await g(0) + log }
    export async function throws() { log = ''; return await g(1) + log }`)
})

// for await closes its iterator, awaiting return(), when the body leaves
// early, and a continue advances it.
test('async: for await closes its iterator on an early exit', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    function* g() { try { yield 1; yield 2; yield 3 } finally { log += 'F' } }
    const own = (ret) => ({ i: 0, next() { this.i++; return Promise.resolve({ value: this.i, done: this.i > 3 }) }, return: ret, [Symbol.asyncIterator]() { return this } })
    export async function broken() { log = ''; for await (const x of g()) { log += x; break } return log }
    export async function thrown() { log = ''; try { for await (const x of g()) throw 'E' } catch (e) { log += e } return log }
    export async function skipped() { log = ''; for await (const x of g()) { if (x < 3) continue; log += x } return log }
    export async function closed() { log = ''; for await (const x of own(() => { log += 'R'; return Promise.resolve({}) })) if (x === 2) break; return log }
    export async function notObject() { try { for await (const x of own(() => 5)) break } catch (e) { return e instanceof TypeError } }`)
})

// Async HOST IMPORTS — a host function returning a thenable becomes a jz
// promise the module can await (made + settled via the runtime's __p_make/
// __p_finish exports; settlement drains + sweeps).
test('async: host imports returning promises are awaitable', async () => {
  if (onWasi() || onKernel()) return
  const src = `import { ft } from 'host'
    async function m(u) { let b = await ft(u); return b.length + ':' + b }
    export let f = (u) => m(u)`
  const out = jz(src, { imports: { host: { ft: (u) => new Promise((res) => setTimeout(() => res('hey:' + u), 5)) } } })
  is(await out.exports.f('x'), '5:hey:x')
  const out2 = jz(`import { bad } from 'host'
    async function m() { let v = await bad(); return v }
    export let f = () => m().catch((e) => 'caught:' + e)`,
    { imports: { host: { bad: () => Promise.reject(new Error('nope')) } } })
  is(await out2.exports.f(), 'caught:nope')
})

// (the limit is the compile's, not the network's: at level 3 these seven lines take 2 to 4 seconds
// to compile on a loaded machine, the two fetches 5 to 50 ms, and the suite's limit is a race with a
// timer that a synchronous compile outlasts. CI's plain level 3 leg timed out here at the default 5
// seconds on two of three landings.)
test('async: bare fetch binds from the JS host — Response methods await in turn', { timeout: 60000 }, async () => {
  if (onWasi() || onKernel()) return
  const { createServer } = await import('node:http')
  const srv = createServer((req, res) => res.end('pong:' + req.url)).listen(0)
  await new Promise(r => srv.once('listening', r))
  try {
    const base = 'http://localhost:' + srv.address().port
    // no import statement: module/web.js lowers the bare call to env.fetch,
    // interop binds globalThis.fetch; the Response crosses as an external
    // handle so .text() dispatches host-side and is awaitable too
    const out = jz(`async function probe(base) {
        let r = await fetch(base + '/alpha')
        let a = await r.text()
        let r2 = await fetch(base + '/beta')
        let b = await r2.text()
        return a + '|' + b
      }
      export let f = (base) => probe(base)`)
    is(await out.exports.f(base), 'pong:/alpha|pong:/beta')
  } finally { srv.close() }
})

test('fetch: host wasi warns (bind env.fetch yourself)', () => {
  const warnings = []
  compile('async function g() { let r = await fetch("x"); return r } export let f = () => g()', { host: 'wasi', warnings: w => warnings.push(w) })
  ok(warnings.some(w => w.code === 'host-global'), 'wasi warning present')
})

// Async generators — the same sync machine with TAGGED yields ({a:1}=await,
// {a:0}=yield), driven by __ag_run: next() returns promises, requests
// serialize through a per-instance queue, yield* delegates through await'd
// next(), and `for await` desugars to plain awaits (usable in async fns too,
// over async iterators, sync iterators, and arrays of promises alike).
test('async generators: protocol, await bodies, sent values', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`async function* g() { yield 1; yield 2 }
                async function drive() {
                  let it = g()
                  let r1 = await it.next()
                  let r2 = await it.next()
                  let r3 = await it.next()
                  return '' + r1.value + r1.done + '|' + r2.value + '|' + r3.done
                }
                export let f = () => drive()`), '1false|2|true')
  is(await val(`async function* g() { let a = await 10; yield a + 1; let b = await (a + 20); yield b }
                async function drive() {
                  let it = g()
                  let r1 = await it.next()
                  let r2 = await it.next()
                  return '' + r1.value + '|' + r2.value
                }
                export let f = () => drive()`), '11|30')
  is(await val(`async function* g() { let x = yield 'a'; yield x + '!' }
                async function drive() { let it = g(); await it.next(); let r = await it.next('hi'); return r.value }
                export let f = () => drive()`), 'hi!')
})

test('async generators: for await + yield* delegation', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`async function* g() { yield 1; yield 2; yield 3 }
                async function sum() { let s = 0; for await (const v of g()) s += v; return s }
                export let f = () => sum()`), 6)
  is(await val(`async function sum() {
                  let s = 0
                  for await (const v of [Promise.resolve(1), 2, Promise.resolve(3)]) s += v
                  return s
                }
                export let f = () => sum()`), 6)
  is(await val(`function* g() { yield 5; yield 6 }
                async function sum() { let s = 0; for await (const v of g()) s += v; return s }
                export let f = () => sum()`), 11)
  is(await val(`async function* inner() { yield 1; yield 2 }
                async function* g() { yield 0; yield* inner(); yield 3 }
                async function drive() { let out = ''; for await (const v of g()) out += v; return out }
                export let f = () => drive()`), '0123')
  // a declaration in a for-await body inside an async generator, as a stream
  // reader binds each chunk (dy/jz#117: 0.9.2 read 'chunk' as declared twice)
  is(await val(`async function* frames(xs) {
                  for await (const data of xs) {
                    const chunk = data
                    if (chunk > 1) { const twice = chunk * 2; yield twice } else yield chunk
                  }
                }
                async function drive() { let out = ''; for await (const v of frames([1, Promise.resolve(2), 3])) out += v + ','; return out }
                export let f = () => drive()`), '1,4,6,')
})

// try/catch/finally across await and yield in an async generator: a rejected
// await, a rejected yielded value or a throw() lands in the catch; return(v)
// at a yield awaits v, then runs the finally blocks, which may await or yield;
// `return E` awaits E; requests queue (ECMA-262 27.6.3).
test('async generators: try/catch/finally across await and yield', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const show = (r) => r.value + ':' + r.done + ','
    const reject = (e) => Promise.reject(e)
    async function* caught() { try { await reject('E'); yield 'no' } catch (e) { yield 'c' + e } yield 'after' }
    async function* fin() { try { yield 1 } finally { await 0; log += 'F' } }
    async function* again() { try { yield 1 } finally { yield 'again'; log += 'Y' } }
    async function* handles() { try { yield 1 } catch (e) { log += e; yield 'h' } yield 'z' }
    async function* rejects() { try { yield reject('Y') } catch (e) { yield 'got' + e } }
    async function* returns() { try { return reject('R') } catch (e) { return 'ret' + e } }
    async function* plain() { log += 'S'; yield 1 }
    export async function awaited() { const it = caught(); return show(await it.next()) + show(await it.next()) + show(await it.next()) }
    export async function returned() { log = ''; const it = fin(); await it.next(); return show(await it.return(5)) + show(await it.next()) + log }
    export async function yieldsAgain() { log = ''; const it = again(); await it.next(); return show(await it.return(5)) + show(await it.next()) + log }
    export async function thrown() { log = ''; const it = handles(); await it.next(); return show(await it.throw('T')) + show(await it.next()) + log }
    export async function yieldedRejection() { const it = rejects(); return show(await it.next()) + show(await it.next()) }
    export async function returnAwaits() { const it = returns(); return show(await it.next()) }
    export async function returnRejectsAtYield() { log = ''; const it = handles(); await it.next(); return show(await it.return(reject('Q'))) + log }
    export async function throwAtStart() { log = ''; const it = plain(); let m = ''; try { await it.throw('X') } catch (e) { m = e } return m + show(await it.next()) + log }
    export async function returnAtStart() { log = ''; const it = plain(); return show(await it.return(Promise.resolve(4))) + show(await it.next()) + log }
    export async function completed() { const it = plain(); await it.next(); await it.next(); let m = ''; try { await it.throw('D') } catch (e) { m = e } return m + show(await it.return(Promise.resolve(3))) }
    export async function queued() { log = ''; const it = handles(); const a = it.next(), b = it.throw('Q'), c = it.return(Promise.resolve(8)), d = it.next(); return show(await a) + show(await b) + show(await c) + show(await d) + log }`)
})

// The driver settles requests and resumes the body in the microtask order
// Node's does, against a ticker counting jobs.
test('async generators: requests settle in microtask order', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const ticker = async (n) => { for (let i = 0; i < n; i++) { log += i; await null } }
    async function* g() { log += 'a'; yield 1; log += 'b'; try { await null; log += 'c'; yield 2 } finally { log += 'f'; await null; log += 'g' } }
    async function* h() { try { yield Promise.resolve('p'); log += 'h' } catch (e) { log += 'x' } return Promise.resolve('q') }
    export async function requests() {
      log = ''
      const it = g(), t = ticker(12)
      const p = it.next().then(r => { log += 'N' + r.value }), q = it.next().then(r => { log += 'M' + r.value }), s = it.return(9).then(r => { log += 'R' + r.value })
      await t; await p; await q; await s
      return log
    }
    export async function values() {
      log = ''
      const it = h(), t = ticker(10)
      const p = it.next().then(r => { log += 'N' + r.value }), q = it.next().then(r => { log += 'M' + r.value })
      await t; await p; await q
      return log
    }
    export async function returnAtStart() {
      log = ''
      const t = ticker(6), it = g()
      const p = it.return(Promise.resolve(3)).then(r => { log += 'R' + r.value }), q = it.next().then(r => { log += 'N' + r.done })
      await t; await p; await q
      return log
    }`)
})

// yield* in an async generator hands next(), throw() and return() to its
// delegate, awaiting each result; a sync delegate's values are awaited
// (CreateAsyncFromSyncIterator).
test('async generators: yield* and for await forward to and close the inner iterator', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const show = (r) => r.value + ':' + r.done + ','
    async function* inner() { try { yield 'a'; yield 'b' } catch (e) { log += 'c' + e; yield 'h'; return 'r' } finally { log += 'I'; await null; log += 'J' } }
    async function* outer() { try { const v = yield* inner(); log += 'v' + v; yield 'z' } finally { log += 'O' } }
    function* sync() { try { yield 1; yield Promise.resolve(2) } catch (e) { log += 's' + e; yield 'k' } finally { log += 'S' } }
    async function* overSync() { const v = yield* sync(); log += 'w' + v }
    function* rejecting() { try { yield 1; yield Promise.reject('R') } finally { log += 'S' } }
    async function* overRejecting() { try { yield* rejecting() } catch (e) { log += 'c' + e } }
    async function* loop() { try { for await (const x of inner()) { yield x; if (x === 'b') break } yield 'end' } finally { log += 'F' } }
    const own = () => ({ next() { return Promise.resolve({ value: 1, done: false }) }, return() { log += 'R'; return Promise.resolve({}) }, [Symbol.asyncIterator]() { return this } })
    async function* viaOwn() { try { yield* own() } catch (e) { log += e instanceof TypeError ? 'T' : 'x'; yield 'p' } }
    const syncOwn = () => ({ next() { return { value: 1, done: false } }, return() { log += 'R'; return {} }, [Symbol.iterator]() { return this } })
    async function* viaSyncOwn() { try { yield* syncOwn() } catch (e) { log += e instanceof TypeError ? 'T' : 'x'; yield 'p' } }
    export async function returned() { log = ''; const it = outer(); await it.next(); return show(await it.return(5)) + log }
    export async function thrown() { log = ''; const it = outer(); await it.next(); return show(await it.throw('X')) + show(await it.next()) + show(await it.next()) + log }
    export async function syncValues() { log = ''; let s = ''; for await (const v of overSync()) s += v; return s + log }
    export async function syncThrown() { log = ''; const it = overSync(); await it.next(); return show(await it.throw('Y')) + show(await it.next()) + log }
    export async function missingThrow() { log = ''; const it = viaOwn(); await it.next(); return show(await it.throw('W')) + log }
    export async function syncMissingThrow() { log = ''; const it = viaSyncOwn(); await it.next(); return show(await it.throw('V')) + log }
    export async function syncRejects() { log = ''; let s = ''; for await (const v of overRejecting()) s += v; return s + log }
    export async function forSyncRejects() { log = ''; try { for await (const v of rejecting()) log += v } catch (e) { log += 'E' + e } return log }
    export async function broken() { log = ''; let s = ''; for await (const v of loop()) s += v; return s + log }
    export async function closedAtYield() { log = ''; const it = loop(); await it.next(); return show(await it.return(7)) + log }`)
})

// Forwarding takes the jobs Node's does: a done return() result ends the
// generator with its value as it is, a missing return() awaits it; a for
// await over an async iterator awaits each next() only.
test('async generators: delegation and for await settle in microtask order', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const ticker = async (n) => { for (let i = 0; i < n; i++) { log += i; await null } }
    async function* inner() { try { yield 'a'; yield 'b' } finally { log += 'I'; await null; log += 'J' } }
    async function* outer(src) { try { yield* src } finally { log += 'O' } }
    const own = (ret) => ({ next() { return Promise.resolve({ value: 1, done: false }) }, return: ret, [Symbol.asyncIterator]() { return this } })
    const closing = async (src, v) => {
      log = ''
      const it = outer(src)
      await it.next()
      const t = ticker(10), p = it.return(v).then(r => { log += 'R' + (typeof r.value === 'object' ? 'obj' : r.value) })
      await t; await p
      return log
    }
    export async function requests() {
      log = ''
      const it = outer(inner()), t = ticker(16)
      const a = it.next().then(r => { log += 'N' + r.value }), b = it.next().then(r => { log += 'M' + r.value }), c = it.return(9).then(r => { log += 'R' + r.value })
      await t; await a; await b; await c
      return log
    }
    export const doneValue = () => closing(own(() => { log += 'r'; return { value: Promise.resolve(9), done: true } }), 5)
    export const noReturn = () => closing({ next() { return Promise.resolve({ value: 1, done: false }) }, [Symbol.asyncIterator]() { return this } }, 5)
    export async function consumer() { log = ''; const t = ticker(12); for await (const v of inner()) log += 'v' + v; await t; return log }`)
})

// An await in a switch, a case's test, a loop's test, step or initializer
// suspends where it stands, in Node's order; an assignment reads its target's
// key and its current value before the await, as concurrent tasks see.
test('async: await in switch, loop heads and assignments', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const tick = async (n) => { for (let i = 0; i < n; i++) { log += i; await null } }
    class W { async write(x) { log += 'w' + x; await null; return x * 10 }
      async run(op) { let r = 0; switch (op) { case 1: r = await this.write(1); break; case 2: r = await this.write(2); case 3: r += await this.write(3); break; case (await this.write(4)) / 10: r = -4; break; default: r = -1 } return r } }
    let total = 0, i = 0, arr = [], calls = 0
    const add = async (n) => { total += await n }
    const slot = async (x) => { arr[i++] = await x }
    const v = async (x) => { calls++; return x }
    export async function switches() { log = ''; const w = new W(), t = tick(16), out = []; for (let k = 1; k < 6; k++) out.push(await w.run(k)); await t; return out.join() + log }
    export async function racing() { total = 0; await Promise.all([add(1), add(2), add(3)]); return total }
    export async function slots() { i = 0; arr = []; const a = slot(new Promise(r => setTimeout(() => r('A'), 5))), b = slot('B'); await a; await b; return arr.join() }
    export async function logical() { calls = 0; let a = 1, b = 0, c = null; a ||= await v(5); b ||= await v(6); c ??= await v(7); a &&= await v(8); return [a, b, c, calls].join() }
    export async function heads() { let n = 0, s = ''; const more = async () => n++ < 4; while (await more()) { if (n === 2) continue; s += n } do { n++; if (n === 7) continue; s += 'd' + n } while (await (n < 8)); for (let k = await 1; k < 4; k = await (k + 1)) { if (k === 2) continue; s += 'k' + k } return s }
    export async function labeled() { let s = ''; outer: for (let a = 0; a < 3; a++) { for (let b = 0; b < 3; b++) { await null; if (b === 1) continue outer; if (a === 2) break outer; s += a + '' + b } } return s }`)
})

// An await in a for-of or for-in body runs once per value, in Node's order; a
// return from the body closes the iterator; a labeled jump reaches its for await.
test('async: await in for-of and for-in bodies', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const tick = async (n) => { for (let i = 0; i < n; i++) { log += i; await null } }
    function* src() { try { yield 1; yield 2; yield 3 } finally { log += 'F' } }
    async function sum(a) { let s = 0; for (const x of a) s += await x; return s }
    async function first(a) { for (const x of a) { if (x > 1) return x * (await 10) } return 0 }
    async function walk() { for (const x of src()) { log += 'x' + x; await null; if (x === 2) return x } }
    async function keys(o) { let s = ''; for (const k in o) s += k + await o[k]; return s }
    async function* echo(a) { for (const x of a) yield await x }
    export async function values() { log = ''; const t = tick(8); const out = [await sum([1, Promise.resolve(2), 3]), await first([1, 2, 3]), await first([0]), await keys({ a: 1, b: Promise.resolve(2) })]; await t; return out.join() + log }
    export async function closes() { log = ''; const t = tick(8); const r = await walk(); await t; return r + log }
    export async function generated() { let s = ''; for await (const v of echo([1, Promise.resolve(2), 3])) s += v; return s }
    export async function labeled() { let s = ''; outer: for await (const x of [1, 2, 3]) { for await (const y of ['a', 'b']) { if (y === 'b') continue outer; if (x === 3) break outer; s += x + y } } return s }`)
})

// A closure made in a loop that awaits keeps its own iteration's bindings,
// a for await's and a for-in's included, while the loop's tasks interleave.
test('async: closures keep their iteration\'s bindings across awaits', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    async function loops() { const fs = []; for (let i = 0; i < 3; i++) { await null; fs.push(() => i) } for (const k in { a: 1, b: 2 }) { await null; fs.push(() => k) } for await (const x of [1, 2]) fs.push(() => x); return fs.map(f => f()).join() }
    async function task(tag) { for (let i = 0; i < 2; i++) { await null; setTimeout(() => { log += tag + i }, 0) } }
    export const bindings = () => loops()
    export async function interleaved() { log = ''; await Promise.all([task('a'), task('b')]); await new Promise(r => setTimeout(r, 5)); return log }`)
})

// A destructuring declaration across an await binds as one anywhere does:
// an object rest, an iterator's values through its protocol, a for await's
// pattern, a default that awaits.
test('async: destructuring with rests and iterators across awaits', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`function* src() { yield 1; yield 2; yield 3 }
    export async function f() { const { a, ...rest } = await Promise.resolve({ a: 1, b: 2, c: 3 }); const [x, ...more] = await src(); let s = ''; for await (const [k, { v = 0 }] of [['p', { v: 1 }], ['q', {}]]) s += k + v; return a + Object.keys(rest).join() + x + more.join() + s }
    export async function awaited() { const { a = await Promise.resolve(1), b = await 2 } = { b: 10 }; const [x = await 3] = []; return a + b + x }`)
})

// A function declaration in a block an async body splits binds at the
// block's start; an async one too, closing over its iteration.
test('async: function declarations in split blocks', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`export async function f(c) { let s = ''; if (c !== 0) { s += h() + await 1; function h() { return 5 } } for (let i = 0; i < 2; i++) { async function step() { await null; return 'i' + i } s += await step() } return s }`)
})

// An async generator's yield* takes a builtin iterable as for-of reads it,
// each value awaited: a string by code point, a Map's entries.
test('async generators: yield* over builtin iterables', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`async function* g(x) { yield* x }
    export async function strings() { let s = ''; for await (const v of g('x😀y')) s += v + '|'; return s }
    export async function entries() { let s = ''; for await (const [k, v] of g(new Map([['k', Promise.resolve(1)], ['j', 2]]))) s += k + typeof v; return s }
    export async function values() { let s = 0; for await (const v of g(new Set([1, Promise.resolve(2)]))) s += v; return s }`)
})

// An object rest of a value an async call resolves to (a layout the promise
// carries, lost to the summary) holds the keys its pattern leaves, for every
// reader: a property read, Object.keys and entries, a for-in.
test('async: an object rest of a resolved value holds its keys', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`const get = async (n) => ({ a: n, b: n * 2, c: n + 1 })
    const h = (v) => { const { a, ...rest } = v; let s = ''; for (const k in rest) s += k; return Object.keys(rest).join() + s + JSON.stringify(Object.entries(rest)) + rest.b }
    export async function passed() { return h(await get(3)) }
    export async function bound() { const { b, ...r } = await get(1); return Object.keys(r).join() + r.c }`)
})

// A call whose arguments await evaluates its callee first, a method's
// receiver and computed key; an optional chain whose base is nullish skips the
// rest of the chain, an await in it too (ECMA-262 EvaluateCall, OptionalChain).
test('async: a call reads its callee before an await in its arguments', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const st = { obj: { tag: 'old', f(v) { return this.tag + v } } }
    const later = async () => { await null; st.obj = { tag: 'new', f(v) { return this.tag + v } }; return 1 }
    const v = async (x) => { log += 'V'; await null; return x }
    const pick = () => { log += 'P'; return (x) => log += 'C' + x }
    const o = { k: 5, a(x) { return log += 'a' + x }, m(x) { return this.k + x } }
    const key = () => { log += 'K'; return 'a' }
    export async function receiver() { return st.obj.f(await later()) }
    export async function callee() { log = ''; pick()(await v(1)); o[key()](await v(2)); const m = (o.m)(await v(3)); return log + m }
    export async function optional() {
      log = ''
      const a = null, b = { c: null }, d = { c: { e: (x) => x * 3 } }, p = { k: 1 }
      return [a?.b(await v(1)), a?.c.e(await v(2)), b.c?.e(await v(3)), d?.c.e(await v(4)), o.m?.(await v(5)), p.m?.(await v(6)), a?.[await v('x')], d?.[await v('c')].e(1), log].join()
    }`)
})

// `using` in an async body disposes its resource after the awaits of the rest
// of its block, a rejection's too.
test('async: using disposes across awaits', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`const log = []
    const res = async (n) => ({ n, [Symbol.dispose]() { log.push('d' + n) } })
    const fail = async () => { using a = await res(1); await null; throw 'e' }
    export async function f() { { using a = await res(4); log.push(a.n); await null } log.push('after'); try { await fail() } catch (e) { log.push(e) } return log.join() }`)
})

// What JS evaluates before a suspension reads before it where another
// activation could tell: a name another call or a closure assigns meanwhile, a
// callee of that name, a method off a receiver whose key the program writes or
// a getter defines (called on that receiver), a constructor, a spread's
// iteration, a shorthand's value, a computed key, an assignment's receiver.
test('async: operands read before an await where JS reads them', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = '', total = 0, n = 1, k = 'a', g = (x) => 'old' + x
    class A { constructor(x) { this.t = 'A' + x } }
    class B { constructor(x) { this.t = 'B' + x } }
    let C = A
    const o = { k: 3, m(x) { return this.k + x }, get h() { log += 'G'; return (x) => log += 'H' + x } }
    const ns = { get B() { log += 'N'; return B } }
    const v = async (x) => { log += 'V'; await null; return x }
    const swap = async () => { await null; g = (x) => 'new' + x; o.m = (x) => 'new' + x; C = B; n = 2; k = 'b'; return 1 }
    const add = async (x) => { total = total + await Promise.resolve(x); return total }
    export async function operand() { log = 'a'; return log + await v(1) }
    export async function concurrent() { total = 0; await Promise.all([add(1), add(2), add(3)]); return total }
    export async function captured() { let x = 1; const bump = async () => { await null; x = 10 }; const p = bump(); const r = x + await Promise.resolve(5); await p; return r + ',' + x }
    export async function callees() { return [g(await swap()), o.m(1)].join() }
    export async function methods() { o.m = function (x) { return 'kept' + x }; const r = o.m(await v(1)); log = ''; o.h(await v(2)); return r + log }
    export async function constructors() { C = A; log = ''; const a = new C(await swap()).t, b = new ns.B(await v(4)).x; return a + log }
    export async function literals() {
      const xs = [1, 2], obj = { a: 1 }
      const later = async () => { await null; xs.push(3); obj.b = 2; n = 5; k = 'z'; return 9 }
      n = 1; k = 'a'
      return JSON.stringify([[...xs, await later()], { ...obj, c: await later() }, { n, c: await later() }, { [k]: await later() }])
    }
    export async function receiver() { let p = { v: 0 }; const old = p; const swapP = async () => { await null; p = { v: 0 }; return 5 }; p.v = await swapP(); return old.v + ',' + p.v }
    export async function local() { let x = 1; x = 2; const out = []; for (let i = 0; i < 2; i++) out.push(x + await Promise.resolve(i)); return out.join() }`)
})

// A promise has no own enumerable property: JSON.stringify gives `{}`, and
// Object.keys, entries, for-in and a spread see nothing, while it still settles.
test('async: a promise enumerates no keys', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`const g = async () => 1
    const box = []
    export function json() { return JSON.stringify([Promise.resolve(1), { p: Promise.reject(2).catch(() => 0) }]) }
    export function keys() { const p = Promise.resolve(1); let s = ''; for (const k in p) s += k; return Object.keys(p).length + '|' + s + '|' + JSON.stringify({ ...p }) + '|' + Object.entries(p).length }
    export function dynamic() { box.push(Promise.resolve(3), { x: 1 }); return box.map(v => JSON.stringify(v)).join() }
    export async function settled() { const p = g(); const s = JSON.stringify(p); return s + (await p) + ('then' in p) }`)
})

// A promise holds no own property: `then`, `catch` and `finally` are
// Promise.prototype's, its state none at all.
test('async: a promise has no own properties', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`const own = (o, k) => Object.hasOwn(o, k)
    const tag = (x) => Object.prototype.toString.call(x)
    export function literal() { const p = Promise.resolve(1); return [p.hasOwnProperty('then'), Object.hasOwn(p, 'catch'), 'then' in p, typeof p.finally].join() }
    export function names() { const p = new Promise(r => r(1)); let s = ''; for (const k in p) s += k; return Object.getOwnPropertyNames(p).length + s }
    export function runtime() { const p = Promise.resolve(1); return ['then', 'catch', 'x'].map(k => p.hasOwnProperty(k) + '/' + (k in p)).join() }
    export function unknown() { return [own(Promise.resolve(1), 'then'), own({ then: 1 }, 'then'), own(Promise.reject(1).catch(() => 0), 'catch')].join() }
    export function tags() { return [tag(Promise.resolve(1)), tag(new Error('e')), tag(new Date(0)), tag({})].join() }`)
})

// A thenable's `then` is read once, a throw of its getter rejecting, and
// called on it in a job; a promise resolved with itself rejects; an await of
// a thenable takes the jobs JS takes.
test('async: a thenable is read once and called on itself', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`export async function getter() { let n = 0; const t = { get then() { n++; return r => r(n) } }; const v = await t; const xs = await Promise.all([t]); return [v, xs[0], n].join() }
    export async function throwing() { const t = { get then() { throw new Error('g') } }; try { await t; return 'no' } catch (e) { return e.message } }
    export async function receiver() { const t = { v: 9, then(r) { r(this.v) } }; return await t }
    export async function cycle() { let res; const p = new Promise(r => { res = r }); res(p); try { await p; return 'no' } catch (e) { return e instanceof TypeError } }
    export async function order() {
      const log = [], t = { then(r) { log.push('then'); r() } }
      const a = (async () => { await t; log.push('a') })()
      const b = (async () => { await null; log.push('b1'); await null; log.push('b2'); await null; log.push('b3') })()
      await a; await b
      return log.join()
    }`)
})

// An object literal's accessor in an async body or a generator is a function
// of its own: its `return` and its declarations are its own, and a method or
// an accessor ahead of a later await keeps its place in the literal.
test('async: an object literal accessor in a suspending body', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`export async function getter() { const o = { get x() { return 5 } }; await null; return o.x }
    export async function setter() { let s = 0; const o = { set x(v) { s = v; return }, y: await 3 }; o.x = o.y; return s }
    export async function method() { const o = { m() { return this.y }, y: await 2 }; return o.m() }
    export async function locals() { function* g() { const o = { get x() { const y = 2; return y } }; yield o.x; const y = 3; yield y } return [...g()].join() }
    export async function loop() { function* g() { for (let i = 0; i < 3; i++) { const o = { get x() { for (;;) { break } return i } }; yield o.x } } return [...g()].join() }
    export async function agen() { async function* g() { const o = { get x() { return 7 } }; yield o.x } const out = []; for await (const v of g()) out.push(v); return out.join() }`)
})

// `await using` disposes its resources as its block exits, last first, each
// [Symbol.asyncDispose]() (else [Symbol.dispose](), unawaited) awaited; a null
// resource awaits once for its block. A disposal throwing over an earlier
// throw throws a SuppressedError of the two (ECMA-262 DisposeResources).
test('async: await using', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`const res = (log, n) => ({ n, async [Symbol.asyncDispose]() { await null; log.push('d' + n) } })
    export async function basic() { const log = []; { await using a = res(log, 1), b = res(log, 2); log.push('body') } log.push('after'); return log.join() }
    export async function fallback() { const log = []; { await using a = { [Symbol.dispose]() { log.push('sd'); return { then() { log.push('awaited') } } } } } return log.join() }
    export async function invalid() { try { await using a = { x: 1 }; return 'no' } catch (e) { return e instanceof TypeError }
    }
    export async function suppressed() {
      try { await using a = { async [Symbol.asyncDispose]() { throw new Error('dispose') } }; throw new Error('body') }
      catch (e) { return [e instanceof SuppressedError, e.error.message, e.suppressed.message, e.name, e.message].join() }
    }
    export async function rejects() { try { await using a = { [Symbol.asyncDispose]() { return Promise.reject(new Error('rej')) } } } catch (e) { return e.message } }
    export async function flow() {
      const log = []
      for (let i = 0; i < 4; i++) { await using r = res(log, i); if (i === 1) continue; if (i === 2) break; log.push('b' + i) }
      const f = async () => { await using r = res(log, 9); return 'ret' }
      log.push(await f())
      for (let i = 0; i < 2; i++) if (i) { await using r = res(log, 'lone') }
      return log.join()
    }
    export async function ticks() {
      const log = []
      const s = n => ({ [Symbol.dispose]() { log.push('s' + n) } })
      const p = (async () => { using x = s(1); await using y = res(log, 2); using z = s(3); await using w = null, v = null; log.push('body') })()
      const q = (async () => { for (let i = 0; i < 6; i++) { log.push('t' + i); await null } })()
      await p; await q
      return log.join()
    }
    export async function heads() {
      const log = []
      for (await using r of [res(log, 1), res(log, 2)]) log.push(r.n)
      async function* src() { yield res(log, 3) }
      for await (await using r of src()) log.push(r.n)
      return log.join()
    }`)
})

// `for (using x of src)` and `for await (using x of src)` in an async body
// dispose each iteration's resource as the iteration leaves, after its awaits.
test('async: for (using x of src) disposes each iteration', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`const log = []
    const res = (n) => ({ n, [Symbol.dispose]() { log.push('d' + n) } })
    async function* src() { yield res(3); yield res(4) }
    export async function f() { for (using r of [res(1), res(2)]) { await null; log.push(r.n) } for await (using r of src()) log.push(r.n); return log.join() }`)
})

// A class in an async body lowers in the body's scope, as in any function.
test('async: a class in the body reads its bindings', async () => {
  if (onWasi() || onKernel()) return
  await agreeAsync(`async function h(n) { await null; const C = class { v() { return n + 1 } }; return new C().v() }
    async function* g() { for (let i = 0; i < 2; i++) { await null; const C = class { v() { return i } }; yield new C().v() } }
    export async function f() { const out = [await h(5)]; for (let i = 0; i < 3; i++) { await null; const C = class { v() { return i } }; out.push(new C().v()) } for await (const v of g()) out.push(v); return out.join() }`)
})

test('async/generator bodies: nested function forms own their returns and declarations', async () => {
  if (onWasi() || onKernel()) return
  // Re-audit finding (2026-08-20): hasReturn/hasYield/hasFreeJump/collectLocals
  // stopped only at '=>' (or nowhere), so a nested function declaration's own
  // `return` forced statement decomposition and read as a machine return.
  const [c0, c1, c2, c3, c4, c5] = valAll([
    `async () => { function helper() { return 1 } return helper() }`,
    `async () => { const v = helper(); function helper() { return 6 } return v }`,
    `async () => { const h = function () { return 2 }; return h() }`,
    `async () => { function helper() { let x = 7; return x } return helper() }`,
    `async () => { function helper() { return 10 } const v = await Promise.resolve(helper()); return v + 1 }`,
    `async () => { const h = () => 3; return h() }`,
  ])
  is(await c0(), 1)
  is(await c1(), 6)
  // Function EXPRESSION with its own return — was decomposed into a machine
  // return pre-fix ("yield inside `const`" rejection).
  is(await c2(), 2)
  // Nested declaration's own locals stay its own (collectLocals boundary).
  is(await c3(), 7)
  // Interleaves with genuine machine effects (await) correctly.
  is(await c4(), 11)
  // Nested arrows keep working (the one boundary the old walkers had).
  is(await c5(), 3)
  // Same machinery, plain generator: fn decl at generator-body top level.
  is(jz(`function* g() { function h() { return 4 } yield h() }
         export let f = () => g().next().value`).exports.f(), 4)
})

test('async: finally overrides rejection with return or throw', async () => {
  if (onWasi() || onKernel()) return
  is(await val(`async function g() { try { await Promise.reject('E') } finally { return 42 } }
    export let f = () => g()`), 42)
  is(await val(`async function g() { try { await Promise.reject('E') } finally { throw 'F' } }
    export let f = () => g().catch(e => e)`), 'F')
  is(await val(`let log = ''; async function g() {
    try { await Promise.reject('E') } catch(e) { log += e; throw 'C' } finally { log += 'F' }
  } export let f = () => g().catch(e => log + e)`), 'EFC')
})

test('async: an await anywhere in an expression suspends at a statement, in source order', async () => {
  if (onWasi() || onKernel()) return
  const g = 'let log = ""; const g = async (x) => { log += x; return x };'
  const cases = {
    operand: [`const q = async (a) => { return await a + 1 }; export let f = () => q(4)`, 5],
    argumentsInOrder: [`${g} const add = (a, b, c) => a * 100 + b * 10 + c; const q = async () => add(await g(1), 2, await g(3)); export let f = async () => (await q()) * 10 + log.length`, 1232],
    conditionalArms: [`${g} const q = async (c) => c ? await g(1) : await g(2); export let f = async () => (await q(true)) * 10 + (await q(false)) + log.length * 100`, 212],
    shortCircuit: [`${g} const q = async (c) => c && await g(7); export let f = async () => (await q(true)) * 10 + ((await q(false)) === false ? 1 : 0) + log.length * 100`, 171],
    ifTest: [`${g} const q = async () => { if (await g(1)) return 5; return 6 }; export let f = () => q()`, 5],
    whileTest: [`let n = 0; const more = async () => n++ < 3; const q = async () => { let s = 0; while (await more()) s += 2; return s }; export let f = () => q()`, 6],
    forTest: [`let n = 0; const more = async () => n++ < 3; const q = async () => { let s = 0; for (let i = 0; await more(); i++) s += i; return s }; export let f = () => q()`, 3],
    memberOfAwait: [`const g = async (x) => ({ v: x }); const q = async () => (await g(3)).v + 1; export let f = () => q()`, 4],
    forOfSource: [`const g = async () => [1, 2, 3]; const q = async () => { let s = 0; for (const v of await g()) s += v; return s }; export let f = () => q()`, 6],
    literalValue: [`${g} const q = async () => ({ a: await g(1), b: [await g(2)] }); export let f = async () => { const o = await q(); return o.a * 10 + o.b[0] }`, 12],
    compound: [`${g} const q = async () => { let v = await g(2); v += await g(3) * 2; return v }; export let f = () => q()`, 8],
    thrown: [`const q = async () => { throw new Error('e' + await Promise.resolve(1)) }; export let f = async () => { try { await q(); return 0 } catch (e) { return e.message } }`, 'e1'],
  }
  for (const [name, [src, want]] of Object.entries(cases)) is(await val(src), want, name)
})

// An object-literal `async m() {}` is a method shorthand whose one-statement
// body arrives bare (the parser's shape for every one-statement body); the
// async lowering took it for a concise expression body and returned the
// statement's own non-value (a NaN-box leak read as 2.78e-307). Reference:
// ECMA-262 15.6 AsyncFunctionBody, 15.7 AsyncGeneratorMethod, 27.7 Promise
// jobs.
test('async: object-literal method shorthands and async generator members', async () => {
  if (onWasi() || onKernel()) return
  const { main } = jz(`const o = {
      async m(x) { if (x) return 5; let y = x + 1; return y },
      async n() { return 'ab' },
      async k(a) { return await o.m(a) },
      async *g() { yield 1; yield 2 },
      async *[Symbol.asyncIterator]() { yield 3 },
    }
    export async function main() {
      let s = 0
      for await (const v of o.g()) s += v
      for await (const v of o) s += v
      return [await o.m(1), await o.m(0), await o.n(), await o.k(3), s]
    }`).exports
  is(await main(), [5, 1, 'ab', 5, 6])
})

test('async: class async and async generator methods, instance and static', async () => {
  if (onWasi() || onKernel()) return
  const { main } = jz(`class C {
      constructor() { this.k = 10 }
      async *g() { yield this.k; yield 2 }
      async m() { return 3 }
      static async *s() { yield 4 }
      static async t() { return 5 }
    }
    export async function main() {
      let t = 0
      const c = new C()
      for await (const v of c.g()) t += v
      for await (const v of C.s()) t += v
      return t + await c.m() + await C.t()
    }`).exports
  is(await main(), 24)
})

// `new Promise()` without an executor throws a TypeError, at the call and through an await.
test('async: a promise without an executor is a TypeError', async () => {
  if (onWasi() || onKernel()) return
  const src = `let sync = 0, awaited = 0
    try { new Promise() } catch (e) { sync = e instanceof TypeError ? 1 : 2 }
    async function foo() { await new Promise(5) }
    export let start = () => foo().catch((e) => { awaited = e instanceof TypeError ? 1 : 2 })
    export let check = () => sync * 10 + awaited`
  for (const optimize of ownedLevels(0, 2)) {
    const m = jz(src, { optimize }).exports
    await m.start()
    is(m.check(), 11, `O${optimize}: both the call and the await reject with a TypeError`)
  }
})

// A host promise awaited is resolved through its own `then`, a host function
// (std/async.js __p_settle): the host promise an export is handed, one a host
// getter returns (`writer.ready`), and one a host method returns, its `catch`
// chained, from an async method: what guest271314's WebSocket server does
// with every frame (jz#111).
test('async: a host promise is awaited through its own then', async () => {
  if (onWasi() || onKernel()) return
  const src = `
class Writer { writer; constructor(ws) { this.writer = ws.getWriter() }
  async write(x) { await this.writer.ready; return this.writer.write(x).catch(console.log) } }
export let awaited = async (p) => (await p) + 1
export let ready = async (ws) => { const w = ws.getWriter(); await w.ready; await w.write(new Uint8Array([7])); return 'ready' }
export let frame = async (ws) => { const w = new Writer(ws); await w.write(new Uint8Array([1, 2])); await w.write(new Uint8Array([3])); return 'written' }
export let rejected = async (p) => { try { await p } catch (e) { return 'caught ' + e } }`
  const want = oracle(src)
  const sink = () => { const got = []; return { got, ws: new WritableStream({ write(c) { got.push([...c]) } }) } }
  const drive = async (m) => {
    const a = sink(), b = sink()
    return [await m.awaited(Promise.resolve(41)), await m.ready(a.ws), a.got, await m.frame(b.ws), b.got, await m.rejected(Promise.reject('no'))]
  }
  const expected = await drive(want)
  for (const optimize of levels(0, 2, 'size')) is(await drive(jz(src, { optimize }).exports), expected, `O${optimize}`)
})

// The job queue runs every job of one call in one drain, and the drain loop
// compacts what the settled promises left (std/async.js `__drain`): 200,000
// awaits, each allocating, stay within a few megabytes (204 MB before).
test('async: a long chain of awaits in one call keeps its memory bounded', async () => {
  // (O0 and hosts other than the JS one compact nothing: the bound is the compaction's)
  if (onWasi() || onKernel() || belowOpt(1)) return
  const r = jz(`const mk = async (i) => ({ v: i, w: [i] })
    export const f = async (n) => { let s = 0; for (let i = 0; i < n; i++) { const o = await mk(i); s += o.v + o.w[0] } return s }`)
  is(await r.exports.f(200000), 200000 * 199999)
  const mb = r.instance.exports.memory.buffer.byteLength / 1048576
  ok(mb < 32, `memory ${mb.toFixed(1)} MB`)
})

// queueMicrotask's callback is a job of its own: called with no arguments,
// after the arguments past it are evaluated, in its place among the jobs.
test('async: queueMicrotask runs its callback with no arguments, in order', async () => {
  if (onWasi() || onKernel()) return
  const src = `export const f = () => {
    const log = []
    queueMicrotask(() => log.push('a'))
    queueMicrotask((...xs) => log.push('n' + xs.length), log.push('x'))
    Promise.resolve().then(() => log.push('p'))
    return Promise.resolve().then(() => log.join(','))
  }`
  is(await jz(src).exports.f(), await oracle(src).f())
})

// A promise's then, catch and finally are methods of its literal: the host
// calls them on a promise it reads inside a result, settled or not, as it
// called the closures they were.
test('async: the host calls then on a promise inside a result', async () => {
  if (onWasi() || onKernel()) return
  for (const optimize of levels(false, 2, 'speed')) {
    const r = jz(`export let f = () => ({ p: Promise.resolve(1), q: 2 })
export let g = () => { let res; const p = new Promise((r) => { res = r }); return { p, go: () => res(5) } }`, { optimize }).exports
    const settled = await new Promise((res) => r.f().p.then(res))
    const o = r.g(), pending = new Promise((res) => o.p.then(res))
    o.go()
    is([settled, await pending], [1, 5], `O${optimize}`)
  }
})

// Resolving a promise with a promise adopts it as a thenable
// (NewPromiseResolveThenableJob): its then runs in a job of its own and the
// settlement in a reaction after it, two jobs, as Node takes them; an await
// takes one (PromiseResolve).
test('async: resolving with a promise takes the two jobs Node takes', async () => {
  if (onWasi() || onKernel()) return
  const src = `export const f = async () => {
    const log = []
    const inner = async () => 1
    const ret = async () => inner()
    ret().then(v => log.push('return ' + v))
    Promise.resolve().then(() => inner()).then(v => log.push('handler ' + v))
    new Promise(res => res(inner())).then(v => log.push('executor ' + v))
    ;(async () => { log.push('await ' + await inner()) })()
    Promise.resolve().then(() => log.push('t1')).then(() => log.push('t2')).then(() => log.push('t3')).then(() => log.push('t4')).then(() => log.push('t5'))
    for (let i = 0; i < 8; i++) await null
    return log.join('|')
  }`
  const want = await oracle(src).f()
  for (const optimize of levels(0, 2, 'size')) is(await jz(src, { optimize }).exports.f(), want, `O${optimize}`)
})

// An async function that never awaits runs its body as it is called and
// settles its promise where the body returns or throws (jzify/async.js
// settledAsync): a value, nothing, a throw, a thenable, another async call's
// promise, an early return, a nested function's return left alone.
test('async: a function that never awaits settles its promise in the jobs Node takes', async () => {
  if (onWasi() || onKernel()) return
  const src = `export const f = async () => {
    const log = []
    const plain = async (x) => { log.push('body ' + x); return x * 2 }
    const none = async () => { log.push('none') }
    const thrower = async (x) => { if (x) throw new Error('bad ' + x); return 'ok' }
    const thenable = async () => ({ then(res) { log.push('then called'); res(7) } })
    const adopt = async () => plain(5)
    const early = async (x) => { if (x > 1) return 'big'; log.push('small') }
    const nested = async () => { const g = () => { return 3 }; return g() + 1 }
    const hoisted = async function () { return g() + h; function g() { return 1 } var h = 2 }
    const p1 = plain(1); log.push('after call')
    none().then(v => log.push('none=' + v))
    p1.then(v => log.push('p1=' + v))
    thrower(1).then(v => log.push('t=' + v), e => log.push('t! ' + e.message))
    thrower(0).then(v => log.push('t0=' + v))
    thenable().then(v => log.push('thenable=' + v))
    adopt().then(v => log.push('adopt=' + v))
    early(2).then(v => log.push('early2=' + v)); early(0).then(v => log.push('early0=' + v))
    nested().then(v => log.push('nested=' + v))
    hoisted().then(v => log.push('hoisted=' + v))
    Promise.resolve().then(() => log.push('tick1')).then(() => log.push('tick2')).then(() => log.push('tick3')).then(() => log.push('tick4'))
    for (let i = 0; i < 6; i++) await null
    return log.join('|')
  }`
  const want = await oracle(src).f()
  for (const optimize of levels(0, 2, 'size')) is(await jz(src, { optimize }).exports.f(), want, `O${optimize}`)
})

// …and compiles to no machine and no driver: the body under a try, its
// promise made where it returns (`__p_done`). (Unoptimized: the runtime's
// names stand, none inlined.)
test('async: a function that never awaits runs no machine', () => {
  const settled = compile('const g = async (x) => x + 1\nexport const f = () => g(1)', { wat: true, optimize: false })
  ok(!/__async_run/.test(settled) && /__p_done/.test(settled), 'no driver, a settled promise')
  ok(/__async_ret/.test(compile('const g = async (x) => (await x) + 1\nexport const f = () => g(1)', { wat: true, optimize: false })), 'an await keeps a machine')
})

// An async function's machine drives itself (jzify/generators.js `self`): its
// frame record holds its promise, its state and the bindings that live across
// an await; it suspends by subscribing itself (`__await`) and completes by
// settling its promise (`__async_ret`).
test('async: an async function\'s machine drives itself from one frame record', () => {
  const out = JSON.stringify(jzify(parse('const g = async (x) => { let t = 0; for (let i = 0; i < x; i++) t += await i; return t }\nexport const f = () => g(3)')))
  ok(out.includes('"__p_async"') && out.includes('"__async_ret"') && out.includes('"__await"'), 'its promise, completion and suspension')
  ok(!out.includes('"__async_run"') && !out.includes('[":","done",') && !out.includes('[":","next",'), 'no driver, step record or iterator')
  ok(/\[":","t",\["\(\)","__tdz",null\]\]/.test(out) && /\[":","i",\["\(\)","__tdz",null\]\]/.test(out), 'its bindings are fields of the frame')
})

// An awaited value keeps the layout its producer gave it: the async runtime
// holds what an async function returns and what one awaits without its identity
// (src/summary/index.js opaque), the summary reading an awaited value off the
// promise it names, Promise.all's an array of its inputs' (COMBINED).
test('async: an awaited value keeps the layout its producer gave it', async () => {
  const src = `const ORD = [[{ qty: 1, cents: 2 }], [{ qty: 3, cents: 4 }, { qty: 5, cents: 6 }]]
const USR = [{ id: 7, tier: 1 }]
const getOrders = async (i) => ORD[i]
const getUser = async (i) => USR[i]
const price = async (line) => line.qty * line.cents
export const f = async () => {
  const u = await getUser(0), lines = await getOrders(1)
  let t = 0
  for (let k = 0; k < lines.length; k++) t += await price(lines[k])
  const rs = await Promise.all([getUser(0), getUser(0)])
  return t + u.id + rs[0].tier + rs[1].id
}`
  const deopt = []
  compile(src, { warnings: (w) => { if (/deopt-prop-read|deopt-dyn-read/.test(w.code) && /line\.|u\.|\.tier|\.id/.test(w.message)) deopt.push(w.message) } })
  is(deopt, [], 'fields read as slots')
  if (onWasi() || onKernel()) return
  is(await jz(src).exports.f(), await oracle(src).f())
})

// What reaches the host through a promise is the host's: a promise inside a
// value is a host Promise (interop.js promiseOf), a closure inside what an
// async function returns or what a then handler passes on stays callable.
test('async: what reaches the host through a promise is the host\'s', async () => {
  if (onWasi() || onKernel()) return
  const r = jz(`const rec = async () => ({ fn: (x) => x * 2 })
export const f = async () => ({ p: Promise.resolve(1), fn: (x) => x + 1 })
export const g = () => rec().then(o => o)`).exports
  const v = await r.f()
  ok(v.p instanceof Promise, 'a host Promise')
  is([await v.p, v.fn(2), (await r.g()).fn(4)], [1, 3, 8])
})

// An await of a call of a module async function hands the call the awaiting
// machine (jzify/async.js splitDirectAsync): no promise between them, the call
// resuming its caller where the promise would have, in Node's order for every
// value it settles with (a value, a promise, a thenable, a getter that throws,
// a rejection), at once or after awaits of its own.
test('async: an awaited call resumes its caller in microtask order, no promise between', async () => {
  const out = JSON.stringify(jzify(parse('const g = async (x) => x + 1\nexport const f = async () => (await g(1)) + (await g(2))')))
  ok(/\["\(\)","__p_done",\[",",[^\]]*"__kc"\]\]/.test(out), 'the callee resumes the machine it is handed')
  ok(/\["\(\)","[^"]*g\d+",\[",",\["\.","[^"]*fr\d+","__m"\]/.test(out), 'the await hands the call its machine')
  ok(/\["=","g",\["=>",\["\(\)","x"\],\["\(\)","[^"]*g\d+",\[",",\[null,null\],"x"\]\]\]\]/.test(out), 'the name passes none')
  if (onWasi() || onKernel()) return
  await agreeAsync(`let log = ''
    const ticker = async (n) => { for (let i = 0; i < n; i++) { log += i % 10; await null } }
    const num = async (x) => x + 1
    const obj = async (x) => ({ x })
    const prom = async (x) => Promise.resolve(x)
    const thn = async (x) => ({ then(r) { log += 'T'; r(x) } })
    const bad = async (x) => ({ get then() { throw 'G' + x } })
    const rej = async (x) => { throw 'R' + x }
    const later = async (x) => { await null; log += 'l'; return x * 2 }
    const laterRej = async (x) => { await null; throw 'L' + x }
    const nested = async (x) => (await later(x)) + (await num(x))
    const sum = async (n) => n === 0 ? 0 : n + await sum(n - 1)
    const twice = async (x) => x * 2
    const shadow = async () => 1
    const later2 = async (o) => { await null; return o }
    const gained = async () => { const o = { x: 1 }; o.then = (r) => r('g'); return o }
    const keyed = async () => { const o = { x: 1 }, k = 'th' + 'en'; o[k] = (r) => r('k'); return o }
    const plainRec = async (x) => ({ x, y: x + 1 })
    const plainArr = async (x) => [x, x + 1]
    const ownArr = async () => { const a = [1, 2]; a.then = (r) => r('a'); return a }
    const keyArr = async () => { const a = [1, 2], k = 'th' + 'en'; a[k] = (r) => r('b'); return a }
    export const thenables = async () => {
      log = ''
      const t = ticker(20)
      log += await gained() + await keyed() + (await plainRec(1)).y + (await later2({ then: (r) => r('L') })) + (await plainArr(5))[1] + await ownArr() + await keyArr()
      await t
      return log
    }
    export const order = async () => {
      log = ''
      const t = ticker(40)
      log += 'n' + await num(1)
      log += 'o' + (await obj(2)).x
      log += 'p' + await prom(3)
      log += 't' + await thn(4)
      try { await bad(5) } catch (e) { log += 'b' + e }
      try { await rej(6) } catch (e) { log += 'r' + e }
      log += 'L' + await later(7)
      try { await laterRej(8) } catch (e) { log += 'x' + e }
      log += 'N' + await nested(9)
      log += 'S' + await sum(5)
      await t
      return log
    }
    export const params = async () => {
      const f = async (e) => { const a = e; try { await null; throw 1 } catch (e) { return a + e } }
      const g = async (n) => { let fs = []; for (let i = 0; i < n; i++) { const j = i * 2; fs.push(() => j); await null } let s = 0; for (const h of fs) s += h(); return s }
      const h = async (x) => { let y = x + 1; const read = () => y; await null; y = y * 2; await null; return read() }
      return [await f(10), await g(4), await h(3)]
    }
    export const values = async () => {
      const all = await Promise.all([1, 2, 3].map(twice))
      const own = async () => { const shadow = async () => 2; return await shadow() }
      return [await twice(4), all, await own(), await shadow(), await twice.length]
    }`)
  // (a class instance's \`then\` method, in a program of its own: beside an
  // object literal's \`then\` getter it reads undefined through an unknown
  // receiver, an accessor read's fallback that skips class methods, as it did
  // before direct awaits)
  await agreeAsync(`let log = ''
    class Th { then(r) { log += 'T'; r('c') } }
    class Tl extends Array { then(r) { log += 'L'; r('d') } }
    const inst = async () => new Th()
    const list = async () => new Tl()
    const tick = async () => { log += 1; await null; log += 2; await null; log += 3 }
    export const instance = async () => { log = ''; const t = tick(); log += await inst() + await list(); await t; return log }`)
  const { num } = jz(`const num = async (x) => x + 1
    const use = async () => await num(1)
    export { num, use }`).exports
  is(await num(41), 42, 'the name an export binds')
})

// A machine keeps in its frame what crosses a suspension and no more: a
// binding one step writes and then reads, the value a resumption brings, the
// exception a catch takes and an await's operand held for the summary are
// locals of the step (jzify/generators.js stepBound).
test('async: a machine\'s frame holds what crosses a suspension, its dispatch what is entered by number', async () => {
  const src = 'const g = async (x) => { const a = x + 1; let b = 0; if (a > 2) b = a; await null; const c = a * 2; b += c; try { await null } catch (e) { return e } return a + b }\nexport const f = () => g(3)'
  const out = JSON.stringify(jzify(parse(src)))
  const frame = /\["const",\["=","[^"]*fr\d+",\["\{\}",\[",",(.*?)\]\]\]\]/.exec(out)?.[1] ?? ''
  ok(/\[":","a",/.test(frame) && /\[":","b",/.test(frame), 'what crosses a suspension is the frame\'s')
  ok(frame && !/\[":","c",/.test(frame) && !/\[":","e",/.test(frame) && !/__sent|__err|__thr|av\d/.test(frame), 'what one step holds is not')
  const loop = JSON.stringify(jzify(parse('const h = async (n) => { let t = 0; for (let i = 0; i < n; i++) t += await i; return t }\nexport const f = () => h(4)')))
  // (the speed tier runs the test in place as well: the first state and the resumption)
  ok(loop.match(/\["===",\["\.","[^"]*fr\d+","__s"\],\[null,\d+\]\]/g)?.length <= 3, 'at most three states entered by number')
  if (onWasi() || onKernel()) return
  is(await jz(src).exports.f(), await oracle(src).f())
})

// The runtime probes a value an async function resolves with for a `then`
// only where its layout may hold one (module/core.js `__p_plain`, src/summary/
// query.js layoutLacks): a record of a closed layout settles without the
// lookup, a thenable of any kind is adopted (the test above).
test('async: a record of a closed layout settles without a then lookup', () => {
  const wat = compile('const r = async (x) => ({ a: x }); export const f = async () => (await r(1)).a', { wat: true })
  ok(/\(i64\.shr_u\s*\(i64\.const 0x[0-9a-f]+\)/.test(wat), 'a mask of the layouts answers')
})

// The mask holds the first 64 layouts, the last of them in the word's sign bit: the compiler compiled by itself wrote such
// a word with a minus sign, and refused the program ("Bad int 0x-…", "Cannot convert string to a BigInt").
test('async: a mask of 64 layouts is written as a word', async () => {
  const src = `const all = () => [${Array.from({ length: 60 }, (_, i) => `{ k${i}: ${i} }`)}]
    const r = async (x) => ({ a: x })
    export const f = async () => (await r(1)).a + all().length`
  ok(/\(i64\.shr_u\s*\(i64\.const 0x[89a-f][0-9a-f]{15}\)/i.test(compile(src, { wat: true })), 'the sign bit is a layout')
  is(await jz(src).exports.f(), 61)
})

// The binding of a `for await` head is the loop's own: one named as a function's outside it wrote that one.
test('async: a for await head declares its own binding', async () => {
  const src = `export let f = async () => { let c = 0; const r = []; const g = async () => { for await (let c of [8]) { c++; r.push(c) } for await (const c of [7]) r.push(c) }; await g(); return [c, ...r].join() }
export let h = async () => { let c = null; const r = []; const g = async () => { for await ([c] of [[1]]) r.push(c) }; await g(); return [c, ...r].join() }`
  const want = oracle(src), got = jz(src).exports
  for (const name of ['f', 'h']) is(await got[name](), await want[name](), name)
})
