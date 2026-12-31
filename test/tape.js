// The IR tape (src/ir/tape.js): a module as parallel typed arrays. Link
// (src/link) decodes the assembled module onto it, runs the whole-module
// passes, and encodes it back for watr; a pass ported to the tape deletes its
// array version. Decode∘encode is the identity on the WAT arrays watr reads
// (op, children, `.type`, `.schemaSid`), the verifier catches a broken link,
// and each link pass has its direct test here.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { T, NONE, resetTape, fromWat, toWat, verify, walk, intern, node, str, push, replace, reserve } from '../src/ir/tape.js'
import { treeshake } from '../src/link/treeshake.js'
import { orderFuncs } from '../src/link/order.js'
import { pruneUnusedThrowRuntime, pruneCatchArms } from '../src/link/throw-runtime.js'
import { ERR, errorCodeLiteral } from '../err-codes.js'
import { stripLocalRenameSuffixes } from '../src/link/rename-locals.js'
import { schemaSections } from '../src/link/sections.js'
import { arenaRewind } from '../src/optimize/arena-rewind.js'
import { sortLocalsByUse } from '../src/optimize/sort-locals.js'
import { fold } from '../src/optimize/fold.js'
import { rotateLoops } from '../src/optimize/rotate-loops.js'
import { funcs } from '../src/optimize/fn.js'
import { T as MARK } from '../src/ast.js'
import { compile } from './util.js'

const same = (a, b) => {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.type === b.type && a.every((x, i) => same(x, b[i]))
  return Object.is(a, b)
}

test('tape: decode then encode is the identity on a WAT module, atoms and `.type` included', () => {
  const body = ['f64.add', ['local.get', '$x'], ['f64.const', 0.5]]
  body.type = 'f64'
  const m = ['module',
    ['global', '$g', ['mut', 'i64'], ['i64.const', 123456789012345678n]],
    ['func', '$f', ['param', '$x', 'f64'], ['result', 'f64'], body, [null, 'lit'], ['f64.const', 'nan:0x8'], ['i32.const', -0]],
    ['@custom', '"jz:i64exp"', true, undefined, null],
  ]
  resetTape()
  const root = fromWat(m)
  is(verify(root), null)
  const back = toWat(root)
  ok(same(m, back), 'structure, atoms and types round-trip')
  is(back[2][4].type, 'f64')
  const tagged = ['i32.const', 3]; tagged.schemaSid = 4
  const blob = ['module', ['@custom', '"jz:schema"', [12, 0, 255]], ['func', '$f', ['drop', tagged]]]
  resetTape()
  const b2 = toWat(fromWat(blob))
  ok(same(blob, b2) && b2[1][2][0] === 12 && b2[2][2][1].schemaSid === 4, 'a byte blob is one atom, a schema id is a column')
  is(back[1][3][1], 123456789012345678n)
  ok(Object.is(back[2][7][1], -0), 'negative zero survives')
  let n = 0
  walk(root, () => { n++ })
  is(n, T.n, 'every node reached once')
})

test('tape: a shared subtree decodes into a node at each use; the tree read stays; the encode is a fresh tree the caller owns', () => {
  resetTape()
  const shared = ['i32.add', ['local.get', '$a'], ['i32.const', 1]], leaf = ['i32.const', 2]
  const f = ['func', '$f', ['drop', shared], ['drop', shared], ['drop', leaf]]
  const m = ['module', f]
  const root = fromWat(m)
  is(verify(root), null, 'a tree, not a graph')
  is(m.length, 2, 'the tree read is untouched'); is(f.length, 5); is(f[2][1], shared)
  const full = ['module', ['func', '$f', ['drop', ['i32.add', ['local.get', '$a'], ['i32.const', 1]]], ['drop', ['i32.add', ['local.get', '$a'], ['i32.const', 1]]], ['drop', ['i32.const', 2]]]]
  const out = toWat(root)
  ok(out !== m && out[1] !== f && out[1][2][1] !== out[1][3][1] && same(out, full), 'both uses of the shared subtree are on the tape; the encode is a fresh tree')
  // the encoded tree is the caller's: a second encode is another fresh tree, and a
  // rewrite of the tape after the encode does not reach into either
  const again = toWat(root)
  ok(again !== out && again[1] !== out[1] && same(again, full), 'a repeated encode is a fresh, equal tree')
  const fn = T.a[root], last = T.next[T.next[T.next[T.a[fn]]]]
  T.next[T.next[T.next[T.a[fn]]]] = NONE   // drop the last statement
  ok(same(toWat(root), ['module', ['func', '$f', ['drop', ['i32.add', ['local.get', '$a'], ['i32.const', 1]]], ['drop', ['i32.add', ['local.get', '$a'], ['i32.const', 1]]]]]), 'the tape rewrite encodes')
  ok(same(out, full) && same(again, full) && same(m, ['module', ['func', '$f', ['drop', shared], ['drop', shared], ['drop', leaf]]]), 'a retained output owns its arrays; the input is as it was')
  T.next[T.next[T.next[T.a[fn]]]] = last
  resetTape()
  ok(same(toWat(fromWat(out)), full), 'decode∘encode∘decode∘encode is the identity')
  is(T.op.length >= T.n, true)
})

test('tape: the columns are fresh per compile, nothing held between them', () => {
  resetTape()
  fromWat(['module', ['func', '$f', ['nop']]])
  const held = T.op
  ok(T.op.length > 0 && T.op.length === T.a.length, 'a compile allocates its columns')
  resetTape()
  ok(T.op !== held && T.op.length === 0, 'the reset drops them: a retained column is a dangling arena pointer in the self-hosted compiler')
  ok(T.a.length === 0 && T.next.length === 0 && T.ty.length === 0 && T.imm.length === 0 && T.sym.length === 0 && T.sid.length === 0, 'every column')
  is(T.n, 0)
})

test('tape: the decode reserves the columns for the whole tree in one step', () => {
  resetTape()
  const before = 5000
  const wide = ['module', ['func', '$f', ...Array.from({ length: before }, (_, i) => ['drop', ['i32.const', i]])]]
  const root = fromWat(wide)
  is(verify(root), null)
  ok(T.n > before && T.op.length >= T.n, 'grown to hold every node')
  is(T.op.length, T.n + (T.n >> 3), 'counted nodes plus one eighth, not the next power of two')
  const columns = T.op, capacity = T.op.length, held = toWat(root)
  reserve(0); reserve(1); reserve(T.n); reserve(capacity)
  ok(T.op === columns, 'smaller and exact-capacity reservations keep the same columns')
  let last = T.a[root]
  while (T.next[last] !== NONE) last = T.next[last]
  while (T.n <= capacity) {
    const added = node(intern('func'))
    T.next[last] = added; last = added
  }
  is(T.op.length, capacity * 2, 'append growth still works beyond the reserved slack')
  is(verify(root), null)
  ok(same(toWat(root).slice(0, held.length), held), 'growth preserves existing nodes and links')
  ok(T.op.length === T.a.length && T.a.length === T.next.length && T.next.length === T.ty.length && T.ty.length === T.imm.length && T.imm.length === T.sym.length && T.sym.length === T.sid.length, 'every column the same capacity')
})

test('tape: the verifier catches a broken link and a cycle', () => {
  resetTape()
  const root = fromWat(['module', ['func', '$f', ['nop']]])
  const fn = T.a[root], name = T.a[fn], nop = T.next[name]
  T.next[name] = 999
  ok(/out of range/.test(verify(root)))
  T.next[name] = nop
  T.next[nop] = name
  ok(/cycle/.test(verify(root)))
  T.next[nop] = NONE
  is(verify(root), null)
})

test('tape: replace keeps the child position', () => {
  resetTape()
  const root = fromWat(['i32.add', ['i32.const', 1], ['i32.const', 2], ['i32.const', 3]])
  const kids = []
  for (let c = T.a[root]; c !== NONE; c = T.next[c]) kids.push(c)
  const fresh = node(intern('local.get')); push(fresh, str('$k'))
  replace(root, kids[1], fresh)
  ok(same(toWat(root), ['i32.add', ['i32.const', 1], ['local.get', '$k'], ['i32.const', 3]]))
  replace(root, kids[0], node(intern('nop')))
  ok(same(toWat(root), ['i32.add', ['nop'], ['local.get', '$k'], ['i32.const', 3]]))
  is(verify(root), null)
})

test('shared late constant pool: profitable literals, exact bits and tier policy', () => {
  const wat = compile(`export let f = (x) => x * 0.041666666666666664 + 0.041666666666666664 * x + 2.5 * x + 2.5 + 2.5`, { wat: true, optimize: 2 })
  ok(/global \$__fc0 f64\n\s+\(f64\.const 2\.5\)/.test(wat), 'the three-use literal takes index 0')
  ok(/global \$__fc1 f64\n\s+\(f64\.const 0\.041666666666666664\)/.test(wat), 'the two-use literal keeps its 17 digits')
  is((wat.match(/\(f64\.const 2\.5\)/g) || []).length, 1, 'only the global initializer carries the literal')
  const one = compile(`export let f = (x) => x * 7.25`, { wat: true, optimize: 2 })
  ok(!/__fc/.test(one), 'a single use is not pooled')
  const off = compile(`export let f = (x) => x * 2.5 + 2.5`, { wat: true, optimize: 3 })
  ok(!/__fc/.test(off), 'the speed tier leaves literals inline')
})

const onTape = (m, f) => { resetTape(); const root = fromWat(m); const r = f(root); is(verify(root), null); return [toWat(root), r] }
const names = (m) => m.filter(n => n[0] === 'func').map(n => n[1])

test('link: treeshake keeps what a root reaches, drops the rest, counts calls from reachable code', () => {
  const m = ['module',
    ['global', '$__dead', ['mut', 'i32'], ['i32.const', 0]],
    ['global', '$__a', ['mut', 'i32'], ['global.get', '$__b']],
    ['global', '$__b', ['mut', 'i32'], ['i32.const', 1]],
    ['global', '$__c', ['mut', 'i32'], ['i32.const', 2]],
    ['func', '$__rt', ['call', '$__leaf']],
    ['func', '$__leaf', ['drop', ['global.get', '$__a']]],
    ['func', '$__orphan', ['call', '$__leaf'], ['drop', ['global.get', '$__dead']]],
    ['func', '$main', ['export', '"main"'], ['call', '$__rt'], ['call', '$__leaf']],
    ['func', '$viaStart', ['drop', ['global.get', '$__c']]],
    ['func', '$viaElem', ['nop']],
    ['func', '$viaRef', ['nop']],
    ['func', '$refs', ['export', '"refs"'], ['drop', ['ref.func', '$viaRef']]],
    ['elem', ['i32.const', 0], 'func', '$viaElem'],
    ['start', '$viaStart'],
  ]
  const [out, calls] = onTape(m, root => treeshake(root, { removeDead: true }))
  is(names(out).join(' '), '$__rt $__leaf $main $viaStart $viaElem $viaRef $refs', 'orphan gone; export, start, elem and ref.func are roots')
  is(out.filter(n => n[0] === 'global').map(n => n[1]).join(' '), '$__a $__b $__c', 'a global read only by a dead function goes; one read by a live initializer stays')
  is(calls.get('$__leaf'), 2, 'calls from the orphan are not counted')
  is(calls.get('$__rt'), 1)
  const [kept] = onTape(m, root => treeshake(root, { removeDead: false, userFuncs: new Set(['$main', '$refs']), userGlobals: new Set() }))
  is(names(kept).join(' '), '$__rt $__leaf $main $viaStart $viaElem $viaRef $refs', 'with removal off a dead runtime function still goes')
})

test('link: functions order by call count, runtime ties by name, user functions keep source order', () => {
  const m = ['module', ['memory', 1],
    ['func', '$__z', ['nop']], ['func', '$__a', ['nop']], ['func', '$user2', ['nop']], ['func', '$user1', ['nop']], ['func', '$hot', ['nop']],
    ['elem', ['i32.const', 0], 'func', '$hot'],
  ]
  const [out] = onTape(m, root => orderFuncs(root, new Map([['$hot', 5], ['$user2', 1], ['$user1', 1]])))
  is(names(out).join(' '), '$hot $user2 $user1 $__a $__z')
  is(out[1][0], 'memory'); is(out.at(-1)[0], 'elem', 'the functions stay between memory and elem')
})

test('link: tied runtime and user functions have a transitive order', () => {
  const inputs = [[], ['$user'], ['$__z', '$user2', '$__a', '$user1'],
    ['$user2', '$__z', '$user1', '$__a'], ['$__a', '$user2', '$__z', '$user1'],
    ['$user2', '$user1', '$__z', '$__a']]
  for (const ns of inputs) for (const count of [0, 3]) {
    const m = ['module', ['memory', 1], ...ns.map(n => ['func', n, ['nop']])]
    const counts = new Map(ns.map(n => [n, count]))
    const expected = ns.filter(n => n.startsWith('$__')).sort().concat(ns.filter(n => !n.startsWith('$__'))).join(' ')
    for (let again = 0; again < 2; again++) {
      const [out] = onTape(m, root => { orderFuncs(root, counts); orderFuncs(root, counts) })
      is(names(out).join(' '), expected, `count ${count}, input ${ns}, repeat ${again}`)
      is(out[1][0], 'memory', 'non-function section stays in place')
    }
  }
})

test('link: equal-count runtime and user functions have a transitive order', () => {
  // A runtime/user tie cannot compare equal while two runtime names compare
  // unequal: insertion sort and V8's sort need not agree on that comparator.
  for (const input of [
    ['$__z', '$user2', '$__a', '$user1'],
    ['$user2', '$__z', '$user1', '$__a'],
    ['$__a', '$user2', '$__z', '$user1'],
    ['$user2', '$user1', '$__z', '$__a'],
  ]) {
    for (const count of [0, 1]) {
      const m = ['module', ...input.map(n => ['func', n, ['nop']])]
      const calls = new Map(input.map(n => [n, count]))
      const [out] = onTape(m, root => orderFuncs(root, calls))
      is(names(out).join(' '), '$__a $__z $user2 $user1', input.join(' '))
      const [again] = onTape(out, root => orderFuncs(root, calls))
      ok(same(out, again), 'ordering again is unchanged')
    }
  }
})

test('link: the throw runtime goes when nothing can catch; a catch anywhere keeps it', () => {
  const m = ['module', ['tag', '$__jz_err', ['param', 'f64']],
    ['func', '$f', ['global.set', '$__jz_last_err_bits', ['i64.const', 7]], ['throw', '$__jz_err', ['f64.const', 1]]]]
  const [out] = onTape(m, root => pruneUnusedThrowRuntime(root, { throws: true, userThrows: false, noEhAbort: false, rawAbi: false }))
  ok(same(out, ['module', ['func', '$f', ['global.set', '$__jz_last_err_bits', ['i64.const', 7]], ['unreachable']]]), 'throw → unreachable, tag gone, the carrier store stays')
  const [raw] = onTape(m, root => pruneUnusedThrowRuntime(root, { throws: true, userThrows: false, noEhAbort: false, rawAbi: true }))
  ok(same(raw[1][2], ['drop', ['i64.const', 7]]), 'the raw ABI drops the carrier store')
  const caught = ['module', ['tag', '$__jz_err', ['param', 'f64']], ['func', '$g', ['try_table', ['catch', '$__jz_err', 0], ['nop']]], ...m.slice(2)]
  const [keep] = onTape(caught, root => pruneUnusedThrowRuntime(root, { throws: true, userThrows: false, noEhAbort: false, rawAbi: false }))
  ok(same(keep, caught), 'a catch in another function keeps every throw')
  const [user] = onTape(m, root => pruneUnusedThrowRuntime(root, { throws: true, userThrows: true, noEhAbort: false, rawAbi: false }))
  ok(same(user, m), 'a user throw keeps the runtime')
  // (a module with a source throw and a host import exports the tag: asked to trap, it keeps neither)
  const handed = ['module', m[1], ['export', '"__jz_err"', ['tag', '$__jz_err']], ...m.slice(2)]
  const [trap] = onTape(handed, root => pruneUnusedThrowRuntime(root, { throws: true, userThrows: true, noEhAbort: true, rawAbi: false }))
  ok(same(trap, ['module', ['func', '$f', ['global.set', '$__jz_last_err_bits', ['i64.const', 7]], ['unreachable']]]), 'a user throw asked to trap: the tag and its export go')
})

test('link: the catch decoder keeps the arm of a code a surviving function raises', () => {
  // The arms are chosen at the pull (catchErrorArms); a raise the passes proved dead since
  // leaves its arm naming a message nothing throws (threecull's six). The first arm's test
  // sets the code the next arms read: it stays a set.
  const read = ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', '$v']]]
  const arm = (code, sid, first) => ['if', ['i32.eq', first ? ['local.tee', '$code', read] : ['local.get', '$code'], ['i32.const', String(code)]],
    ['then', ['local.set', '$sid', ['i32.const', String(sid)]], ['br', '$found']]]
  const decoder = (...arms) => ['func', '$__catch_error', ['param', '$v', 'f64'], ['result', 'f64'], ['local', '$code', 'i32'], ['local', '$sid', 'i32'],
    ['block', '$found', ...arms, ['return', ['local.get', '$v']]], ['f64.convert_i32_s', ['local.get', '$sid']]]
  const raise = (code) => ['func', `$__throw_${code}`, ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(code)]]]
  const TYPE = ERR.NOT_ITERABLE, RANGE = ERR.ARRAY_LENGTH, GONE = ERR.TYPED_OFFSET_ALIGN
  const facts = { errorSids: [[3, 'TypeError'], [4, 'RangeError']],
    namedUses: [{ sid: 3, funcName: '__catch_error' }, { sid: 4, funcName: '__catch_error' }, { sid: 3, funcName: '__throw_x' }] }
  const [out] = onTape(['module', decoder(arm(TYPE, 3, true), arm(RANGE, 4), arm(GONE, 4)), raise(RANGE)], root => pruneCatchArms(root, facts))
  ok(same(out[1], decoder(['local.set', '$code', read], arm(RANGE, 4))), 'the arms of the codes nothing raises go, the first one\'s set of the code stays')
  is(facts.namedUses.map(u => `${u.funcName}:${u.sid}`).join(' '), '__catch_error:4 __throw_x:3',
    'the class no arm makes leaves the decoder\'s named uses; another function\'s stays')
  const all = decoder(arm(TYPE, 3, true), arm(RANGE, 4))
  const [kept] = onTape(['module', all, raise(TYPE), raise(RANGE)], root => pruneCatchArms(root, { errorSids: facts.errorSids, namedUses: [] }))
  ok(same(kept[1], all), 'every code raised: the decoder stays as it was')
})

test('link: scope suffixes strip when the bare name is unambiguous in its function', () => {
  const x1 = `$x${MARK}f3_1`, x2 = `$x${MARK}f3_2`, y1 = `$y${MARK}f3_1`
  const m = ['module', ['func', '$f', ['local', x1, 'i32'], ['local', x2, 'i32'], ['local', y1, 'f64'], ['local.set', y1, ['f64.const', 1]], ['drop', ['local.get', x1]]],
    ['func', '$g', ['param', y1, 'f64'], ['local', '$y', 'f64'], ['drop', ['local.get', y1]]]]
  const [out] = onTape(m, root => stripLocalRenameSuffixes(root))
  ok(same(out[1], ['func', '$f', ['local', x1, 'i32'], ['local', x2, 'i32'], ['local', '$y', 'f64'], ['local.set', '$y', ['f64.const', 1]], ['drop', ['local.get', x1]]]), 'two x declarations keep their suffixes, the lone y loses its')
  ok(same(out[2], m[2]), 'a declared bare name blocks the strip')
})

test('link: the schema section lists only surviving schemas, by tag or by named use', () => {
  const tagged = ['i32.const', 1]; tagged.schemaSid = 1
  const m = ['module', ['func', '$f', ['export', '"f"'], ['drop', tagged]], ['func', '$mk', ['nop']]]
  const facts = { schemas: [['a'], [null, ['t', 'b']], ['c']], namedUses: [{ sid: 2, funcName: 'mk' }, { sid: 0, funcName: 'gone' }], errorSids: [[1, 'RangeError'], [0, 'TypeError']] }
  const [out] = onTape(m, root => schemaSections(root, facts))
  const schema = out.find(n => n[0] === '@custom' && n[1] === '"jz:schema"')[2]
  is(schema.join(','), [3, 1, 3, 1, 48, 2, 0, 1, 3, 1, 98, 1, 3, 1, 99].join(','), 'schema 0 shrinks to its id, 1 is tagged, 2 is used by name')
  is(out.find(n => n[0] === '@custom' && n[1] === '"jz:errcls"')[2].join(','), [1, 1, 10, 82, 97, 110, 103, 101, 69, 114, 114, 111, 114].join(','), 'only the surviving error class')
})

// A pass that rebuilds a node loses its mark (a loop's copy, optimize/wide-accumulator.js), and a
// schema whose only construction lost it had no layout for the host to read an Error by. The node
// still says what it makes: each form of an object's pointer names its schema.
test('link: a schema is live where a node makes its pointer, marked or not', () => {
  const OBJECT = 6, ARRAY = 1
  const hi = (type, sid) => (((0x7FF8 << 16) | (type << 15) | sid) >>> 0).toString(16).toUpperCase().padStart(8, '0')
  const facts = (n) => ({ schemas: Array.from({ length: n }, (_, i) => ['p' + i]), namedUses: [], errorSids: [] })
  const live = (body) => {
    const [out] = onTape(['module', ['func', '$f', ['export', '"f"'], ...body]], root => schemaSections(root, facts(5)))
    const schema = out.find(n => n[0] === '@custom' && n[1] === '"jz:schema"')?.[2]
    if (!schema) return ''
    // (a dead schema is its id as text, one character here; a live one its property, two)
    const ids = []
    for (let at = 1, id = 0; id < 5; id++) { const len = schema[at + 2]; if (len === 2) ids.push(id); at += 3 + len }
    return ids.join(',')
  }
  is(live([['drop', ['call', '$__mkptr', ['i32.const', OBJECT], ['i32.const', 2], ['local.get', '$o']]]]), '2', 'the call of a literal type and schema')
  is(live([['drop', ['call', `$__mkptr_${OBJECT}_3_d`, ['local.get', '$o']]]]), '3', 'the helper specialized for the pair')
  is(live([['drop', ['f64.const', `nan:0x${hi(OBJECT, 1)}00000410`]]]), '1', 'the folded pointer')
  is(live([['drop', ['f64.reinterpret_i64', ['i64.or', ['i64.const', `0x${hi(OBJECT, 4)}00000000`], ['i64.extend_i32_u', ['local.get', '$o']]]]]]), '4', 'a re-boxing\'s prefix')
  is(live([['drop', ['call', '$__mkptr', ['i32.const', ARRAY], ['i32.const', 2], ['local.get', '$o']]], ['drop', ['f64.const', `nan:0x${hi(ARRAY, 3)}00000410`]],
    ['drop', ['call', '$__mkptr', ['local.get', '$t'], ['i32.const', 1], ['local.get', '$o']]], ['drop', ['call', `$__mkptr_${ARRAY}_4_d`, ['local.get', '$o']]],
    ['drop', ['i64.or', ['i64.const', '0x0000000100000002'], ['i64.const', '0x0003000300000000']]], ['drop', ['f64.const', 1.5]], ['drop', ['i64.const', 7]],
    ['drop', ['i64.eq', ['i64.and', ['local.get', '$x'], ['i64.const', '0xFFFFFFFF00000000']], ['i64.const', `0x${hi(OBJECT, 2)}00000000`]]]]), '',
    'a pointer of another type, a type no literal names, a constant that is no pointer (its tag bits an object\'s, under no NaN prefix) and a test of a value\'s schema make none')
})

test('arena rewind on the tape: save at entry, restore around every return and the fall-through; unsafe callees veto', () => {
  const alloc = ['call', '$__alloc', ['i32.const', 8]]
  const m = ['module',
    ['func', '$helper', ['result', 'i32'], ['call', '$__alloc_hdr', ['i32.const', 1]]],
    ['func', '$f', ['export', '"f"'], ['result', 'f64'], ['local', '$x', 'i32'],
      ['if', ['i32.eqz', ['local.get', '$x']], ['then', ['return', ['f64.const', 1]]]],
      ['drop', ['call', '$helper']],
      ['f64.convert_i32_s', alloc]],
    ['func', '$g', ['result', 'i32'], ['drop', ['call', '$__alloc', ['i32.const', 8]]], ['global.set', '$k', ['i32.const', 1]], ['i32.const', 0]],
    ['func', '$h', ['result', 'i32'], ['call', '$__alloc', ['i32.const', 8]]],
  ]
  const [out] = onTape(m, root => arenaRewind(root, { rewindable: new Map([['$f', 'f64'], ['$g', 'i32']]), heapAddr: null }))
  const save = `$${MARK}heap_save0`, ret = `$${MARK}arena_ret0`
  ok(same(out[2], ['func', '$f', ['export', '"f"'], ['result', 'f64'], ['local', '$x', 'i32'],
    ['local', save, 'i32'], ['local', ret, 'f64'], ['local.set', save, ['global.get', '$__heap']],
    ['if', ['i32.eqz', ['local.get', '$x']], ['then', ['return', ['block', ['result', 'f64'],
      ['local.set', ret, ['f64.const', 1]], ['global.set', '$__heap', ['local.get', save]], ['local.get', ret]]]]],
    ['drop', ['call', '$helper']],
    ['local.set', ret, ['f64.convert_i32_s', alloc]], ['global.set', '$__heap', ['local.get', save]], ['local.get', ret]]),
    'f rewinds: a transitively safe helper is fine')
  ok(same(out[3], m[3]), 'a global.set vetoes')
  ok(same(out[4], m[4]), 'a function the records do not allow is untouched')
  const [shared] = onTape(m, root => arenaRewind(root, { rewindable: new Map([['$f', 'f64']]), heapAddr: 64 }))
  ok(same(shared[2][7], ['local.set', save, ['i32.load', ['i32.const', 64]]]), 'shared memory keeps the heap pointer in memory')
  const commented = ['module', ['func', '$t', ['result', 'i32'], ';; header\n', ['local', '$x', 'i32'], ['i32.load', ['call', '$__alloc', ['i32.const', 8]]], ';; trailing\n']]
  const [c] = onTape(commented, root => arenaRewind(root, { rewindable: new Map([['$t', 'i32']]), heapAddr: null }))
  ok(same(c[1], ['func', '$t', ['result', 'i32'], ';; header\n', ['local', '$x', 'i32'], ['local', save, 'i32'], ['local', `$${MARK}arena_ret0`, 'i32'], ['local.set', save, ['global.get', '$__heap']],
    ['local.set', `$${MARK}arena_ret0`, ['i32.load', ['call', '$__alloc', ['i32.const', 8]]]], ['global.set', '$__heap', ['local.get', save]], ['local.get', `$${MARK}arena_ret0`]]), 'comment atoms: transparent in the header, dropped after the last instruction')
})

test('arena rewind on the tape: a return inside another return operand runs cleanup', () => {
  const m = ['module',
    ['memory', 1],
    ['global', '$__heap', ['export', '"heap"'], ['mut', 'i32'], ['i32.const', 1024]],
    ['func', '$__alloc', ['param', '$n', 'i32'], ['result', 'i32'], ['local', '$old', 'i32'],
      ['local.set', '$old', ['global.get', '$__heap']],
      ['global.set', '$__heap', ['i32.add', ['local.get', '$old'], ['local.get', '$n']]],
      ['local.get', '$old']],
    ['func', '$f', ['export', '"f"'], ['param', '$early', 'i32'], ['result', 'i32'],
      ['drop', ['call', '$__alloc', ['i32.const', 32]]],
      ['return', ['block', ['result', 'i32'],
        ['if', ['local.get', '$early'], ['then', ['return', ['i32.const', 17]]]],
        ['i32.const', 23]]]],
  ]
  const [out] = onTape(m, root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))
  const { f, heap } = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(out))).exports
  for (const early of [0, 1, 1, 0]) {
    is(f(early), early ? 17 : 23)
    is(heap.value, 1024, 'both exits release the allocation')
  }
})

test('locals sort on the tape: by type under 128 declarations, the hottest in the one-byte zone above; params stay', () => {
  const m = ['module', ['func', '$f', ['export', '"f"'], ['param', '$p', 'f64'], ['local', '$a', 'f64'], ['local', '$b', 'i32'], ['local', '$c', 'v128'], ['local', '$d', 'i32'], ['local.set', '$c', ['local.get', '$c']]]]
  const [out] = onTape(m, root => sortLocalsByUse(root))
  is(out[1].slice(3, 8).map(l => l[1]).join(' '), '$p $b $d $a $c', 'an exported function sorts too')
  const commented = ['module', ['func', '$t', ['local', '$a', 'f64'], ';; a template comment\n', ['local', '$b', 'i32'], ['nop']]]
  const [c] = onTape(commented, root => sortLocalsByUse(root))
  is(c[1].slice(2, 5).map(l => Array.isArray(l) ? l[1] : l).join(' '), '$b ;; a template comment\n $a', 'a comment atom in the header is transparent')
  const many = ['func', '$g', ['result', 'i32']]
  for (let i = 0; i < 130; i++) many.push(['local', `$l${i}`, i % 2 ? 'f64' : 'i32'])
  many.push(['drop', ['local.get', '$l129']], ['drop', ['local.get', '$l129']], ['drop', ['local.get', '$l7']], ['local.get', '$l0'])
  const [big] = onTape(['module', many], root => sortLocalsByUse(root))
  const names = big[1].slice(3, 133).map(l => l[1]), types = big[1].slice(3, 133).map(l => l[2])
  ok(names.indexOf('$l129') < 128 && names.indexOf('$l7') < 128 && names.indexOf('$l0') < 128, 'the used locals take one-byte indices')
  ok(types.slice(0, 128).join('').match(/^(i32)+(f64)+$/) && types.slice(128).join('').match(/^(i32)+(f64)+$|^(i32)+$|^(f64)+$/), 'each side of the boundary groups by type')
})

// The remaining body passes on the tape (fold and loop rotation) rewrite functions in place.
const body = (mod, pass) => { resetTape(); const root = fromWat(mod); for (const f of funcs(root)) pass(f); is(verify(root), null); return toWat(root) }
const fn = (...stmts) => ['module', ['func', '$f', ['param', '$x', 'i32'], ['param', '$d', 'f64'], ['result', 'i32'], ['local', '$t', 'f64'], ['local', '$u', 'f64'], ...stmts]]
const INF = ['f64.const', Infinity]

test('fold on the tape: a finite value against an infinity or a NaN decides, a select on a constant takes its arm', () => {
  // the guard on a value jz converted itself: `select(v, 0, ne(convert(x), inf))` is v
  const guard = (v) => ['select', v, ['i32.const', 0], ['f64.ne', ['f64.convert_i32_s', ['local.get', '$x']], INF]]
  ok(same(body(fn(guard(['local.get', '$x'])), fold), fn(['local.get', '$x'])), 'a converted i32 is finite')
  // through a local every definition of which is finite
  const viaLocal = fn(['local.set', '$t', ['f64.convert_i32_s', ['local.get', '$x']]], ['select', ['local.get', '$x'], ['i32.const', 0], ['f64.ne', ['local.get', '$t'], INF]])
  ok(same(body(viaLocal, fold), fn(['local.set', '$t', ['f64.convert_i32_s', ['local.get', '$x']]], ['local.get', '$x'])), 'a local defined finite everywhere is finite')
  // a parameter, a local with one non-finite definition, a NaN constant: undecided
  const viaParam = fn(['select', ['local.get', '$x'], ['i32.const', 0], ['f64.ne', ['local.get', '$d'], INF]])
  ok(same(body(viaParam, fold), viaParam), 'a parameter may be anything')
  const mixed = fn(['local.set', '$t', ['f64.convert_i32_s', ['local.get', '$x']]], ['local.set', '$t', ['local.get', '$d']], ['select', ['local.get', '$x'], ['i32.const', 0], ['f64.ne', ['local.get', '$t'], INF]])
  ok(same(body(mixed, fold), mixed), 'one definition of any value keeps the guard')
  ok(same(body(fn(['f64.eq', ['f64.const', 2.5], ['f64.const', 'nan:0x8000000000000']]), fold), fn(['i32.const', 0])), 'eq against a NaN is 0')
  ok(same(body(fn(['i32.eqz', ['i32.const', 0]]), fold), fn(['i32.const', 1])))
  // the dropped arm must be inert
  const effect = fn(['select', ['local.get', '$x'], ['call', '$g'], ['i32.const', 1]])
  ok(same(body(effect, fold), effect), 'an arm with an effect is kept')
  // and unable to trap: a division by zero, a truncation of NaN would trap where the select does
  for (const arm of [['i32.div_s', ['local.get', '$x'], ['local.get', '$x']], ['i32.rem_u', ['local.get', '$x'], ['local.get', '$x']], ['i32.trunc_f64_s', ['local.get', '$d']]]) {
    const trapping = fn(['select', ['local.get', '$x'], arm, ['i32.const', 1]])
    ok(same(body(trapping, fold), trapping), `an arm that may trap is kept: ${arm[0]}`)
  }
  const sat = fn(['select', ['local.get', '$x'], ['i32.trunc_sat_f64_s', ['local.get', '$d']], ['i32.const', 1]])
  ok(same(body(sat, fold), fn(['local.get', '$x'])), 'a saturating truncation cannot trap')
})

test('fold on the tape: a comparison of two constants is its answer, a mask by a constant its operand or the constant', () => {
  const k = (v) => ['f64.const', v], one = (b) => fn(['i32.const', b ? 1 : 0])
  for (const [op, a, b] of [['f64.eq', 3, 3], ['f64.ne', 3, 3], ['f64.lt', 2.5, 3], ['f64.le', 3, 3], ['f64.gt', 2.5, 3], ['f64.ge', -0, 0], ['f64.eq', 0, -0], ['f64.lt', -Infinity, 1], ['f64.ne', 1e300, 1e-300]]) {
    const want = op === 'f64.eq' ? a === b : op === 'f64.ne' ? a !== b : op === 'f64.lt' ? a < b : op === 'f64.le' ? a <= b : op === 'f64.gt' ? a > b : a >= b
    ok(same(body(fn([op, k(a), k(b)]), fold), one(want)), `${op} of ${a} and ${b}`)
  }
  // a NaN of any payload compares as a NaN does
  for (const op of ['f64.eq', 'f64.lt', 'f64.le', 'f64.gt', 'f64.ge']) ok(same(body(fn([op, k('nan'), k('nan:0x7FF8000200000000')]), fold), one(false)), `${op} of two NaNs`)
  ok(same(body(fn(['f64.ne', k('nan'), k('nan')]), fold), one(true)), 'ne of two NaNs')
  const open = fn(['f64.lt', ['local.get', '$d'], k(3)])
  ok(same(body(open, fold), open), 'a comparison of a local stays')
  const test = ['f64.le', ['local.get', '$d'], k(2147483647)], x = ['local.get', '$x']
  ok(same(body(fn(['i32.and', test, ['i32.const', 1]]), fold), fn(test)), 'a truth value masked by 1 is itself')
  ok(same(body(fn(['i32.and', ['i32.const', 1], test]), fold), fn(test)), 'on either side')
  const word = fn(['i32.and', x, ['i32.const', 1]])
  ok(same(body(word, fold), word), 'a word masked by 1 is its low bit')
  ok(same(body(fn(['i32.and', x, ['i32.const', -1]]), fold), fn(x)), 'a full mask passes the word')
  ok(same(body(fn(['i32.or', x, ['i32.const', 0]]), fold), fn(x)), 'so does an or with nothing')
  ok(same(body(fn(['i32.and', x, ['i32.const', 0]]), fold), fn(['i32.const', 0])), 'a mask of nothing is 0')
  ok(same(body(fn(['i32.or', x, ['i32.const', -1]]), fold), fn(['i32.const', -1])), 'an or with every bit is every bit')
  const effect = fn(['i32.and', ['call', '$g'], ['i32.const', 0]])
  ok(same(body(effect, fold), effect), 'an operand with an effect is kept')
  // the comparison a spliced call leaves of its literal argument, with the mask around it
  ok(same(body(fn(['select', x, ['i32.const', 7], ['i32.and', ['f64.eq', k(3), k(3)], ['i32.const', 1]]]), fold), fn(x)), 'a decided test takes its arm')
})

test('rotate loops on the tape: the top test becomes a guard and a fused back edge', () => {
  const loop = (cond) => ['block', '$brk', ['local.set', '$t', ['f64.const', 1]], ['loop', '$l', ['br_if', '$brk', cond], ['local.set', '$x', ['i32.add', ['local.get', '$x'], ['i32.const', 1]]], ['br', '$l']]]
  const cond = ['i32.ge_s', ['local.get', '$x'], ['i32.const', 10]]
  ok(same(body(fn(loop(cond)), rotateLoops), fn(['block', '$brk', ['local.set', '$t', ['f64.const', 1]], ['br_if', '$brk', cond], ['loop', '$l', ['local.set', '$x', ['i32.add', ['local.get', '$x'], ['i32.const', 1]]], ['br_if', '$l', ['i32.lt_s', ['local.get', '$x'], ['i32.const', 10]]]]])), 'the compare flips for the back edge')
  ok(same(body(fn(loop(['i32.eqz', ['local.get', '$x']])), rotateLoops)[1][7][4][3], ['br_if', '$l', ['local.get', '$x']]), 'an eqz strips')
  ok(same(body(fn(loop(['f64.lt', ['local.get', '$d'], ['f64.const', 1]])), rotateLoops)[1][7][4][3][2], ['i32.eqz', ['f64.lt', ['local.get', '$d'], ['f64.const', 1]]]), 'an f64 compare wraps: NaN')
  const cont = fn(['block', '$brk', ['loop', '$l', ['br_if', '$brk', cond], ['br_if', '$l', ['local.get', '$x']], ['br', '$l']]])
  ok(same(body(cont, rotateLoops), cont), 'a branch to the loop label keeps the top test')
  // a body that dispatches keeps its top test: rotated, the join would end in the
  // back edge, a second taken branch on every arm but one
  const step = ['local.set', '$x', ['i32.add', ['local.get', '$x'], ['i32.const', 1]]]
  const top = (...stmts) => fn(['block', '$brk', ['loop', '$l', ['br_if', '$brk', cond], ...stmts, step, ['br', '$l']]])
  const ld = (o) => ['i32.load', ['i32.add', ['local.get', '$y'], ['i32.const', o]]]
  const chain = (a, b, c) => ['local.set', '$s', ['i32.add', ['local.get', '$s'], ['if', ['result', 'i32'], ['i32.eqz', ['local.get', '$k']],
    ['then', a], ['else', ['if', ['result', 'i32'], ['i32.eq', ['local.get', '$k'], ['i32.const', 1]], ['then', b], ['else', c]]]]]]
  const table = ['block', '$b2', ['block', '$b1', ['block', '$b0', ['br_table', '$b0', '$b1', '$b2', ['local.get', '$k']]],
    ['local.set', '$s', ld(0)], ['br', '$b2']], ['local.set', '$s', ld(4)]]
  for (const [stmts, what] of [[[chain(ld(0), ld(4), ld(8))], 'a three-arm chain of loads'], [[table], 'a br_table into the body']])
    { const f = top(...stmts); ok(same(body(f, rotateLoops), f), `${what} keeps the top test`) }
  const guarded = (f) => { const b = body(f, rotateLoops)[1][7]; return b[2][0] === 'br_if' && b[3][0] === 'loop' }
  const two = ['local.set', '$s', ['if', ['result', 'i32'], ['local.get', '$k'], ['then', ld(0)], ['else', ['i32.const', 0]]]]
  for (const [stmts, what] of [
    [[two], 'a two-way join (a checked read and its cold arm)'],
    [[['if', ['local.get', '$k'], ['then', ['i32.store', ['local.get', '$y'], ['i32.const', 0]]]]], 'a one-armed if that stores'],
    [[['if', ['local.get', '$k'], ['then', ['br', '$brk']]]], 'an if that only leaves (an exit)'],
    [[chain(['local.get', '$a'], ['i32.add', ['local.get', '$a'], ['i32.const', 1]], ['i32.const', 2])], 'a chain of values watr makes selects'],
    [[['local.set', '$s', ['if', ['result', 'i32'], ['i32.lt_u', ['local.get', '$k'], ['local.get', '$d']], ['then', ld(0)],
      ['else', ['if', ['result', 'i32'], ['i32.lt_u', ['local.get', '$k'], ['local.get', '$e']], ['then', ld(4)], ['else', ['i32.rem_u', ['local.get', '$k'], ['local.get', '$d']]]]]]]],
      'a ladder of range tests (a remainder\'s fast paths)'],
    [[['block', '$ib', ['loop', '$il', ['br_if', '$ib', ['local.get', '$y']], chain(ld(0), ld(4), ld(8)), ['br', '$il']]]], 'a nested loop\'s dispatch, which stays inside it'],
  ]) ok(guarded(top(...stmts)), `${what}: the loop rotates`)
})
