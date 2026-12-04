// A function its callers hand arrays of different kinds is a copy for each kind
// (src/compile/narrow/param-abi.js splitArrayKinds). One body's parameter held the join of its
// callers' arguments: a Float64Array at one call and a plain array at another is a value of two
// tags, which names no array to the summary, so the plain array was lost to it wherever it
// flowed. Its elements were anything in the whole module: a sum over them might concatenate
// strings, and every read asked the kind at run time, in the helper and in the loops of the
// function that made the array. A copy per kind reads one kind of storage each.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { compile, funcWat, jz, oracle } from './util.js'

const src = `
const T = new Float64Array(16), S = new Float32Array(16), I = new Int16Array(16), U = new Uint8Array(16), W = new Uint16Array(16)
const P = [], Q = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3]
for (let i = 0; i < 16; i++) { T[i] = Math.sin(i); S[i] = Math.cos(i); I[i] = i * 7 - 40; U[i] = i * 13; W[i] = i * 300; P.push(Math.cos(i) * 2) }
function tap(v, i) { return v[i] }
function leaf(v, i) { return tap(v, i) * 2 - tap(v, (i + 1) % 16) }
function part(v, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i] * 5; return s }
function sum(v, n) { let s = 0; for (let i = 0; i < n; i++) s += leaf(v, i); return s }
function depth(v, n) { return n < 1 ? 0 : v[n - 1] + depth(v, n - 1) }
function wide(v, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i]; return s }
function pair(a, b, n) { let s = 0; for (let i = 0; i < n; i++) s += a[i] * b[i]; return s }
function same(v, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i] * 3; return s }
function any(v, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i]; return s }
export let run = (k) => sum(T, 16) * k + sum(P, 16) + sum(Q, 16) + depth(T, 8) + depth(P, 8)
  + wide(T, 4) + wide(S, 4) + wide(I, 4) + wide(U, 4) + wide(W, 4)
  + pair(T, P, 16) + pair(P, T, 16) + pair(T, T, 16) + same(P, 16) + same(Q, 16) + part(U, 4) + part(U.subarray(2), 4) + part(U.subarray(4, 9), 4)
export let pick = (x, k) => any(x, 4) + any(T, 4) + any(P, 4) * k`

// the program's own functions of a module's text, and the functions each calls (the runtime's apart)
const shape = (optimize) => {
  const text = compile(src, { wat: true, optimize })
  const has = (name) => text.includes(`(func $${name}\n`) || text.includes(`(func $${name} `)
  const callsOf = (name) => [...new Set(funcWat(text, name).match(/call \$[^_\s()][^\s()]*/g) ?? [])].map(c => c.slice(6)).sort().join(' ')
  // (a sum that may join strings, a read that asks what it reads, an element converted)
  const dynamic = (name) => funcWat(text, name).match(/call \$__(add_slow|str_concat\w*|to_num|dyn_get\w*|typed_idx\w*)/)?.[0]?.slice(6) ?? null
  return { has, callsOf, dynamic }
}
// each function as written: nothing spliced, nothing the tail merges
const written = { level: 2, sourceInline: false, watr: false }

test('array kinds: a function handed a typed array and a plain one is a copy for each', () => {
  if (belowOpt(2)) return
  const { has, callsOf, dynamic } = shape(written)
  // two kinds at one parameter: the function keeps its first callers', the others call a copy
  ok(has('sum') && has('sum$Array'), 'sum, handed a Float64Array and two plain arrays, is two')
  ok(!has('sum$Array$'), 'the two plain arrays call one copy')
  // what a copy calls is handed its kind: the helper splits with it, in the same pass
  is(callsOf('sum'), 'leaf', 'the function calls the helper')
  is(callsOf('sum$Array'), 'leaf$Array', 'and its copy the helper\'s copy')
  // (a third level: the pass that makes a copy counts the copy's calls and looks at what it calls again)
  is(callsOf('leaf'), 'tap', 'the helper calls its own')
  is(callsOf('leaf$Array'), 'tap$Array', 'and the helper\'s copy that one\'s copy')
  // a function that calls itself: each kind's copy calls itself, and nothing calls the function as written
  is(callsOf('depth$Float64Array'), 'depth$Float64Array', 'a recursion over a typed array calls itself')
  is(callsOf('depth$Array'), 'depth$Array', 'and the one over a plain array itself')
  ok(!has('depth'), 'the function as written, whose own call named no kind, is left with no caller')
  // two parameters: a copy for each combination the calls hand
  ok(has('pair') && has('pair$Array$Float64Array') && has('pair$Float64Array$Float64Array'), 'three combinations of two parameters\' kinds are three functions')
  // one kind at every call: one function
  ok(has('same') && !has('same$Array'), 'two plain arrays are one kind')
  // (a view and the array it is of are one kind: the summary joins them, the bit read at run time)
  ok(has('part') && !has('part$Uint8Array'), 'a Uint8Array and two views of it are one kind')
  // more kinds than a function is copied for: left as written
  ok(has('wide') && !has('wide$Float32Array') && !has('wide$Int16Array'), 'five kinds leave the function one')
  // an export's own array beside the module's: the plain array calls its copy, and the typed ones, the
  // export's Float64Array and (in the body the boundary mints for a Float32Array, after the inliners) its
  // Float32Array, the copies the typed constructors' pass names (narrow/specialize.js)
  ok(callsOf('pick').split(' ').includes('any$Array') && callsOf('pick$Float32Array').split(' ').includes('any$Array'), `the plain array calls its copy: ${callsOf('pick')}; ${callsOf('pick$Float32Array')}`)
  ok(callsOf('pick$Float32Array').split(' ').includes('any$Float32Array'), 'and the export\'s body for a Float32Array a copy of that kind')
  // and no copy asks what it reads: a plain array's elements are the numbers its maker stored
  for (const name of ['tap', 'tap$Array', 'leaf', 'leaf$Array', 'sum', 'sum$Array', 'depth$Float64Array', 'depth$Array', 'pair', 'pair$Array$Float64Array', 'pair$Float64Array$Float64Array', 'same', 'any$Array', 'any$Float64Array', 'any$Float32Array'])
    is(dynamic(name), null, `${name} reads one kind of storage`)
})

test('array kinds: with the pass off the plain array is anything, everywhere', () => {
  if (belowOpt(2)) return
  // (the cliff the pass answers, shown: the test above is of nothing if these read numbers)
  const { has, dynamic } = shape({ ...written, splitArrayKinds: false })
  ok(!has('sum$Array') && !has('leaf$Array') && !has('depth$Array'), 'no copy')
  ok(dynamic('leaf') !== null, `the helper asks what it reads: ${dynamic('leaf')}`)
  ok(dynamic('depth') !== null, `the recursion's sum may join strings: ${dynamic('depth')}`)
  ok(dynamic('same') !== null, `and a function no typed array reaches converts each element, its array having passed through one that does: ${dynamic('same')}`)
  // a copy is bytes: the size tier makes none
  ok(!shape('size').has('sum$Array'), 'no copy at the size tier')
})

test('array kinds: every level answers as JavaScript does', () => {
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const { exports } = jz(src, { optimize })
    for (const k of [0, 2, -1.5]) is(exports.run(k), want.run(k), `run(${k}) at ${optimize}`)
    for (const x of [[1, 2, 3, 4], Float64Array.of(1, 2, 3, 4), Float32Array.of(1.5, 2, 3, 4), Int16Array.of(1, -2, 3, 4)])
      is(exports.pick(x, 3), want.pick(x, 3), `pick(${x.constructor.name}) at ${optimize}`)
  }
})
