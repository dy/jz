import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { captureRuntimeInspect } from '../src/compile/func-inspect.js'
import { onKernel, ownedLevels } from './_matrix.js'
import { compile } from './util.js'

const inspect = (src, opts = {}) => compile(src, { ...opts, inspect: true }).inspect.runtime

test('runtime inspection: final exports include transitive allocation and host effects', () => {
  if (onKernel()) return
  const src = 'export function f(x){return x*2}'
  const plain = compile(src), first = compile(src, { inspect: true })
  is(first.wasm, plain, 'inspection does not change bytes')
  is(first.inspect.runtime.f, { noAllocation: true, noHostCalls: true, boundedWork: true, maxInstructions: 5 })
  is(inspect('export function f(n){return new Float64Array(n)}').f.noAllocation, null, 'allocation is not certified')
  is(inspect(src), first.inspect.runtime, 'A → allocating B → A has no leaked facts')
  is(inspect(src), first.inspect.runtime, 'A → A')
  const mod = ['module',
    ['func', '$host', ['import', '"env"', '"host"']],
    ['func', '$helper', ['call', '$host']],
    ['func', '$f', ['export', '"f"'], ['call', '$helper']]]
  is(captureRuntimeInspect(mod).f, { noAllocation: null, noHostCalls: null, boundedWork: null, maxInstructions: null })
  is(captureRuntimeInspect(['module']), {}, 'empty module')
})

test('runtime inspection: bounded counters, recursion and unknown work', () => {
  if (onKernel()) return
  const src = 'export function process(a){for(let i=0;i<128;i++)a[i]=a[i]*0.5}'
  for (const optimize of ownedLevels(0, 3)) {
    const r = inspect(src, { optimize, noSimd: true }).process
    is(r.noAllocation, true); is(r.noHostCalls, true); is(r.boundedWork, true)
    ok(Number.isSafeInteger(r.maxInstructions) && r.maxInstructions >= 128, 'conservative instruction bound')
  }
  const get = (body, shared = false) => captureRuntimeInspect(['module', ['func', '$f', ['export', '"f"'], ...body]], shared).f
  is(get([['call', '$f']]).boundedWork, null, 'recursion')
  is(get([['call_indirect', ['type', '$t'], ['i32.const', 0]]]).noHostCalls, null, 'indirect target')
  is(get([['memory.copy', ['i32.const', 0], ['i32.const', 0], ['local.get', '$n']]]).boundedWork, null, 'bulk work')
  is(get([['i32.store', ['i32.const', 0], ['i32.const', 1]]], true).noAllocation, null, 'shared allocator may live in memory')
  const loop = ['loop', '$loop', ['local.set', '$i', ['i32.add', ['local.get', '$i'], ['i32.const', 2]]],
    ['br_if', '$loop', ['i32.lt_u', ['local.get', '$i'], ['i32.const', -1]]]]
  is(get([loop]).boundedWork, null, 'stride may skip the unsigned exit forever')
  loop[2] = ['if', ['local.get', '$c'], ['then', loop[2]]]
  is(get([loop]).boundedWork, null, 'conditional progress')
  is(get([['loop', '$loop', ['br', '$loop']]]).boundedWork, null, 'infinite loop')
})

test('runtime inspection: the init guard an export opens with is initialization', () => {
  // Where init is an entry (optimize/watr-tail.js legalizeInit), an export runs it first
  // where the host has not; its arm, a call of init or init inlined, is not the export's work.
  const grow = ['drop', ['memory.grow', ['i32.const', 1]]]
  const mod = (arm, ...body) => ['module', ['global', '$__init_done', ['mut', 'i32'], ['i32.const', 0]],
    ['func', '$__start', ['export', '"_initialize"'], grow],
    ['func', '$f', ['export', '"f"'], ['if', ['i32.eqz', ['global.get', '$__init_done']], ['then', arm]], ...body, ['f64.const', 1]]]
  // func 1 + if 1 + i32.eqz 1 + global.get 1 + f64.const 1
  const r = captureRuntimeInspect(mod(['call', '$__start']))
  is(r.f, { noAllocation: true, noHostCalls: true, boundedWork: true, maxInstructions: 5 })
  is(r._initialize.noAllocation, null, 'init itself still allocates')
  is(captureRuntimeInspect(mod(grow)).f.noAllocation, true, 'init inlined into the arm')
  is(captureRuntimeInspect(mod(['call', '$__start'], ['call', '$__start'])).f.noAllocation, null, 'a call of init past the guard is the export\'s')
})

test('runtime inspection: a frame that stores its mark back allocates nothing', () => {
  // optimize/arena-rewind.js: a rewound frame reads the cursor as it is entered and
  // stores it back at each return, or hands it to its conditional release.
  const heap = ['global', '$__heap', ['mut', 'i32'], ['i32.const', 64]]
  const give = ['func', '$give', ['param', '$save', 'i32'],
    ['if', ['i32.gt_u', ['global.get', '$__heap'], ['local.get', '$save']], ['then', ['global.set', '$__heap', ['local.get', '$save']]]]]
  const fn = (...body) => ['func', '$f', ['export', '"f"'], ['param', '$a', 'i32'], ['local', '$m', 'i32'], ...body]
  const alloc = (...rest) => captureRuntimeInspect(['module', heap, give, ...rest]).f.noAllocation
  const mark = ['local.set', '$m', ['global.get', '$__heap']], back = ['global.set', '$__heap', ['local.get', '$m']]
  const eight = ['local.set', '$m', ['i32.const', 8]]
  is(alloc(fn(mark, back)), true, 'the mark stored back')
  is(alloc(fn(mark, ['call', '$give', ['local.get', '$m']])), true, 'the mark handed to the release')
  is(alloc(fn(['local.set', '$m', ['local.tee', '$a', ['global.get', '$__heap']]], ['global.set', '$__heap', ['local.get', '$a']])), true, 'a copy of the mark')
  is(alloc(fn(eight, ['drop', ['i32.load', ['local.get', '$m']]], mark, back)), true, 'a local an address held before the mark (watr reuses locals)')
  is(alloc(fn(mark, eight, back)), null, 'an address written over the mark')
  is(alloc(fn(mark, ['if', ['local.get', '$a'], ['then', eight]], back)), null, 'on one path the local holds an address')
  is(alloc(fn(mark, ['block', '$b', ['br_if', '$b', ['local.get', '$a']], eight], back)), null, 'a branch past the write meets the path through it')
  is(alloc(fn(mark, ['loop', '$l', back, eight, ['br_if', '$l', ['local.get', '$a']]])), null, 'a loop brings the address round to the store')
  is(alloc(fn(back)), null, 'a local never written holds no mark')
  is(alloc(fn(['global.set', '$__heap', ['local.get', '$a']])), null, 'an export\'s parameter is the host\'s value')
  is(alloc(fn(mark, ['call', '$give', ['local.get', '$m']]), ['func', '$g', ['export', '"g"'], ['call', '$give', ['i32.const', 8]]]), null,
    'a release another caller hands an address')
  // an exception lands at a catch's label from anywhere in the body
  const caught = (...body) => fn(mark, ['block', '$c', ['try_table', ['catch_all', '$c'], ...body]], back)
  is(alloc(caught(['drop', ['i32.load', ['local.get', '$a']]])), true, 'a catch keeps the marks its body never writes')
  is(alloc(caught(eight, ['drop', ['i32.load', ['local.get', '$a']]], mark)), null, 'a catch knows nothing of a local its body writes')
})

test('runtime inspection: nondecimal counter immediates cannot forge a work proof', () => {
  const inspectLoop = (step, bound) => captureRuntimeInspect(['module',
    ['func', '$f', ['export', '"f"'], ['local', '$i', 'i32'],
      ['loop', '$loop', ['local.set', '$i', ['i32.add', ['local.get', '$i'], ['i32.const', step]]],
        ['br_if', '$loop', ['i32.lt_u', ['local.get', '$i'], ['i32.const', bound]]]]]]).f.boundedWork
  // Both even strides skip UINT32_MAX forever. Decimal-prefix parsing would
  // read the bound as 0, or the stride as 1, and incorrectly certify the loop.
  is(inspectLoop(2, '0xffffffff'), null)
  is(inspectLoop('1_000', 4294967295), null)
})

test('runtime inspection: a closed closure table resolves indirect calls to its entries', () => {
  const mod = (body = [], table = ['table', 1, 'funcref'], entry = ['f64.const', 1]) => ['module',
    ['type', '$t', ['func', ['result', 'f64']]],
    table,
    ['elem', ['i32.const', 0], 'func', '$entry'],
    ['func', '$entry', ['type', '$t'], entry],
    ['func', '$f', ['export', '"f"'], ['drop', ['call_indirect', ['type', '$t'], ['i32.const', 0]]], ...body]]
  // func 1 + drop 1 + call_indirect 1 + index 1 + the widest entry (func 1 + const 1).
  is(captureRuntimeInspect(mod()).f, { noAllocation: true, noHostCalls: true, boundedWork: true, maxInstructions: 6 })
  const open = (m) => captureRuntimeInspect(m).f
  is(open(mod([], ['table', ['export', '"t"'], 1, 'funcref'])).noAllocation, null, 'an exported table is open')
  is(open(mod([], ['table', ['import', '"env"', '"t"'], 1, 'funcref'])).noAllocation, null, 'an imported table is open')
  is(open(mod([['table.set', ['i32.const', 0], ['ref.func', '$entry']]])).noHostCalls, null, 'a written table is open')
  is(open(mod([], ['table', 1, 'funcref'], ['call', '$__alloc'])).noAllocation, null, 'an allocating entry reaches every indirect call')
  is(open(mod([], ['table', 1, 'funcref'], ['f64.convert_i32_s', ['memory.grow', ['i32.const', 1]]])).noAllocation, null)
  is(open(['module', ['func', '$f', ['export', '"f"'], ['call_indirect', ['type', '$t'], ['i32.const', 0]]]]).boundedWork, null, 'no table at all')
})

test('runtime inspection: the native host keeps its closure table closed', () => {
  if (onKernel()) return
  // (two closures `f` may hold, called through the table: a call of one the summary names is a direct
  // call, and of a few it names, tests and direct calls, a pass these compiles turn off)
  const src = 'export const make = (k) => (x) => x * k\nexport const shift = (k) => (x) => x + k\nlet f = make(2)\nexport function apply(x){ return f(x) }\nexport function swap(k){ f = k > 0 ? make(k) : shift(k) }'
  const optimize = { callClosureFamilies: false }
  const native = inspect(src, { host: 'native', optimize }), js = inspect(src, { optimize })
  is(native.apply.noHostCalls, true, 'native: the closure call resolves through the closed table')
  is(native.apply.noAllocation, null, 'the polymorphic closure still reaches numeric coercion and arena writes')
  is(js.apply.noHostCalls, null, 'js: the exported table can contain a host function')
  is(js.apply.noAllocation, null, 'js: the exported table stays reachable from outside')
  const wat = compile(src, { host: 'native', wat: true, optimize })
  ok(!/__jz_table/.test(wat), 'native exports no table')
  ok(/__jz_table/.test(compile(src, { wat: true, optimize })), 'js still exports it')
  // with the pass on, the call is of the two bodies by name: no host's table entry is reached
  is(inspect(src, { optimize: true }).apply.noHostCalls, true, 'js: a family called by tests reaches no table')
})

test('runtime inspection: imported and expression table entries cannot hide effects', () => {
  const base = ['module',
    ['type', '$t', ['func']], ['table', 2, 'funcref'],
    ['import', '"host"', '"f"', ['func', '$host', ['type', '$t']]],
    ['func', '$local'],
    ['func', '$f', ['export', '"f"'], ['call_indirect', ['type', '$t'], ['i32.const', 0]]]]
  for (const elem of [
    ['elem', ['i32.const', 0], 'func', '$host', '$local'],
    ['elem', ['i32.const', 0], 'funcref', ['ref.func', '$host'], ['ref.func', '$local']],
  ]) {
    const f = captureRuntimeInspect([...base, elem]).f
    is(f.noAllocation, null); is(f.noHostCalls, null); is(f.boundedWork, null)
  }
  is(captureRuntimeInspect(base).f.noHostCalls, null, 'an empty table proves no target')
})
