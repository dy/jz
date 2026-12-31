// Every way out of and round a loop, and every place that reads behind it. A name is held
// without the value it is declared with only where no read can find that value: a bare
// `let` (src/summary/definite.js), a parameter its body writes over (src/prepare/handlers.js
// localizeDeadParams), a small array of the module used for scratch (src/compile/plan/scratch.js).
// A program is one loop in an outer one, a jump in its body, and a name for each pair of a
// place that writes and a place that reads.
import test from 'tst'
import { population, sampled } from './_population.js'

// A loop of three rounds counted by `i`. In it: `test` and `step` stand where an expression may, `body` where statements may;
// `end` behind them, in a loop that leaves there.
const LOOPS = {
  'a for': (at) => `for (i = 0; ${at.test} i < 3; ${at.step} 0) { i++; ${at.body} }`,
  'a while': (at) => `i = 0; while ((${at.test} i < 3)) { i++; ${at.body} }`,
  'a do': (at) => `i = 0; do { i++; ${at.body} } while ((${at.test} i < 3));`,
  'a for of': (at) => `i = 0; for (const e of L) { i++; ${at.body} }`,
  'a for without a test': (at) => `i = 0; for (;; ${at.step} 0) { if ((${at.test} i >= 3)) break; i++; ${at.body} }`,
  'a for that leaves at its end': (at) => `i = 0; for (;; ${at.step} 0) { if (++i > 5) return r; ${at.body} if (i >= 3) break; }`,
  'a while of true': (at) => `i = 0; while (true) { i++; ${at.body} if ((${at.test} i >= 3)) break; if (i > 5) return r; }`,
  'a do of true': (at) => `i = 0; do { if (++i > 5) return r; ${at.body} if (i >= 3) break; } while (true);`,
}
const JUMPS = { 'no jump': '', 'a break': 'break;', 'a continue': 'continue;', 'a break of the outer': 'break A;', 'a continue of the outer': 'continue A;',
  'a return': 'return r;', 'a throw': 'throw 1;' }
const AROUND = {
  nothing: (loop) => loop,
  'a handler': (loop, at) => `try { ${loop} } catch (e) { ${at.handler} }`,
  'a cleanup': (loop, at) => `try { ${loop} } finally { ${at.handler} }`,
}
const WRITES = ['test', 'step', 'behind', 'arm'], READS = ['test', 'step', 'head', 'tail', 'past', 'out', 'handler']
const NAMES = WRITES.flatMap(write => READS.map(read => ({ write, read }))), each = NAMES.map((_, k) => k)

// How a program holds the name of number `k`: its declaration, in the module or in the function, and the ways to write and read it.
const HELD = {
  'a local': { local: (k) => `x${k}`, write: [(k, v) => `x${k} = ${v}`], read: [(k) => `x${k}`] },
  'a parameter': { param: (k) => `p${k}`, write: [(k, v) => `p${k} = ${v}`], read: [(k) => `p${k}`] },
  'a variable of the module': { decl: (k) => `let m${k}; const give${k} = (v) => { m${k} = v }; const look${k} = () => m${k};`,
    write: [(k, v) => `m${k} = ${v}`, (k, v) => `give${k}(${v})`], read: [(k) => `m${k}`, (k) => `look${k}()`] },
  'a variable of the module, by a hook': { decl: (k) => `let m${k}; const H${k} = () => 0; H${k}.look = () => m${k}; H${k}.give = (v) => { m${k} = v };`,
    write: [(k, v) => `m${k} = ${v}`, (k, v) => `H${k}.give(${v})`], read: [(k) => `H${k}.look()`] },
  'a variable of the module, by a key of the run': { decl: (k) => `let m${k}; const H${k} = {}; for (const e of ['a', 'look']) H${k}[e] = () => m${k};`,
    write: [(k, v) => `m${k} = ${v}`], read: [(k) => `H${k}.look()`] },
  'an element of the module': { decl: (k) => `const W${k} = [0, 0]; const give${k} = (v) => { W${k}[0] = v; W${k}[1] = v + 1 };`,
    write: [(k, v) => `W${k}[0] = ${v}`, (k, v) => `give${k}(${v})`], read: [(k) => `W${k}[0]`] },
}
const OWN = ['h', 'L', ...['m', 'give', 'look', 'H', 'W'].flatMap(name => each.map(k => name + k))]

const program = (held, loop, jump, around, n) => {
  const { decl, local, param, write, read } = HELD[held]
  const wrote = (place) => each.filter(k => NAMES[k].write === place).map(k => write[(k + n) % write.length](k, 1 + k % 8))
  const told = (place) => each.filter(k => NAMES[k].read === place).map(k => { const x = read[(k + n) % read.length](k); return `r = (r * 31 + (${x} === undefined ? 9 : ${x})) % 1000003` })
  const list = (all) => all.map(s => s + ';').join(' '), comma = (all) => all.map(s => s + ',').join(' ')
  const leave = JUMPS[jump], when = '(c + i + a) % 3 === 0'
  const at = { test: comma([...told('test'), ...wrote('test')]), step: comma([...told('step'), ...wrote('step')]), handler: list(told('handler')),
    body: `${list(told('head'))} ${leave ? `if (${when}) ${leave}` : ''} ${list(wrote('behind'))} if (${when}) { ${leave} } else { ${list(wrote('arm'))} } ${list(told('tail'))}` }
  const locals = [...(local ? each.map(local) : []), 'r = 1', 'i = 0'].join(', ')
  return { name: `${held}: ${loop}, ${jump}, ${around} around it`, sides: [loop, jump, around], args: [0, 1, 2].map(c => [(c + n) % 3]),
    src: `${decl ? each.map(decl).join(' ') : ''} const L = [1, 2, 3];
      const h = (${['c', ...(param ? each.map(param) : [])].join(', ')}) => { let ${locals};
        A: for (let a = 0; a < 2; a++) { ${AROUND[around](LOOPS[loop](at), at)} ${list(told('past'))} }
        ${list(told('out'))} return r };
      export const f = (c) => h(${['c', ...(param ? each.map(k => k + 20) : [])].join(', ')})` }
}

for (const held in HELD) test(sampled(`definite assignment: ${held}, over the loops and the ways out of them`), () => {
  const all = Object.keys(LOOPS).flatMap(loop => Object.keys(JUMPS).flatMap(jump => Object.keys(AROUND).map(around => [loop, jump, around])))
  // (one walk answers for all of them: the whole grid once, a fifth of it for the others. A module's array is held in
  // locals by a pass of level 2; what the rest hold, level 0 shows)
  const kept = all.map((of, n) => program(held, ...of, n)).filter((_, n) => held === 'a local' || n % 5 === 0)
  population(held, kept, { configs: [held === 'an element of the module' ? 2 : 0], own: OWN, chunk: 4, opts: { _open: false } })
})
