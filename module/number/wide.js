/**
 * BigInts of any size, in a program whose source shows it needs more than 64 bits (src/ir/bigint.js `wideBig`).
 *
 * A BigInt travels as one 64-bit word, its payload, raw or in a cell (src/ir/bigint.js). In such a program the
 * payload of a value in [-2^62, 2^62) is the value itself; any other's is a handle, the NaN-box of a cell of limbs:
 *
 *     +0  i64  the handle itself, so a reader of a boxed payload (`i64.load` of its cell) reads the payload here too
 *     +8  i32  the count of limbs, bit 31 the sign
 *     +12 u32… the magnitude's limbs, the least first, the last one nonzero
 *
 * A value has one form, so two small payloads are equal as words and a small one never equals a handle; and a small
 * payload never spells a box (its top two bits agree, a box's differ), so a collector may read any payload as a value.
 *
 * A result's cell is allocated ahead of what its computation needs besides, which `__big_done` gives back with the
 * result's own unused limbs.
 *
 * @module number/wide
 */
import { deps } from '../../src/bridge.js'
import { PTR } from '../../src/ctx.js'
import { errorCodeLiteral, ERR } from '../../err-codes.js'
import { ptrNanHex } from '../../layout.js'

const get = (l) => `(local.get $${l})`, set = (l, v) => `(local.set $${l} ${v})`, int = (n) => `(i32.const ${n})`, big = (n) => `(i64.const ${n})`
const add = (a, b) => `(i32.add ${a} ${b})`, sub = (a, b) => `(i32.sub ${a} ${b})`, step = (l) => set(l, add(get(l), int(1)))
const LOW = '0xffffffff', SIGN = '0x80000000', COUNT = '0x7fffffff'
/** The most limbs a value takes: V8's 2^30 bits. */
const MOST = 1 << 25

const at = (p, i) => add(get(p), `(i32.shl ${i} (i32.const 2))`)
/** Limb `i` of the cell in local `p`, as an i64, and its store. */
const limb = (p, i) => `(i64.load32_u offset=12 ${at(p, i)})`
const put = (p, i, v) => `(i64.store32 offset=12 ${at(p, i)} ${v})`
/** Limb `i`, or 0 past the `n` the cell in `p` holds. */
const limbIn = (p, i, n) => `(if (result i64) (i32.lt_u ${i} ${get(n)}) (then ${limb(p, i)}) (else (i64.const 0)))`
const count = (p) => `(i32.and (i32.load offset=8 ${get(p)}) (i32.const ${COUNT}))`
const sign = (p) => `(i32.shr_u (i32.load offset=8 ${get(p)}) (i32.const 31))`
/** Whether every payload in the locals is a value itself: its top two bits agree. */
const small = (...ls) => `(i64.ge_s ${ls.map(l => `(i64.xor ${get(l)} (i64.shl ${get(l)} (i64.const 1)))`).reduce((a, b) => `(i64.or ${a} ${b})`)} (i64.const 0))`
const upTo = (i, n, body, label = 'l') => `(block $${label}e (loop $${label}
      (br_if $${label}e (i32.ge_u ${get(i)} ${n}))
      ${body}
      ${step(i)}
      (br $${label})))`
const raise = (code) => `(global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(code)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(code)}))`

export default (ctx) => {
  const std = ctx.core.stdlib
  deps({
    __big_new: ['__alloc'],
    __big_done: [],
    __big_cell: ['__alloc'],
    __big_box: ['__alloc'],
    __big_len: [],
    __big_of: ['__big_done', '__big_new'],
    __big_ofu: ['__big_done', '__big_new'],
    __big_low: [],
    __big_mag: [],
    __big_cmp: ['__big_mag'],
    __big_eq: ['__big_cmp'],
    __big_sum: ['__big_new', '__big_len', '__big_cell', '__big_mag', '__big_done'],
    __big_add: ['__big_sum'],
    __big_sub: ['__big_sum'],
    __big_mul: ['__big_new', '__big_len', '__big_cell', '__big_done'],
    __big_divide: ['__big_of', '__big_new', '__big_len', '__big_cell', '__big_mag', '__big_done', '__alloc'],
    __big_div: ['__big_divide'],
    __big_rem: ['__big_divide'],
    __big_bits: ['__big_new', '__big_len', '__big_cell', '__big_done'],
    __big_and: ['__big_bits'],
    __big_or: ['__big_bits'],
    __big_xor: ['__big_bits'],
    __big_left: ['__big_new', '__big_len', '__big_cell', '__big_done'],
    __big_right: ['__big_new', '__big_done'],
    __big_shl: ['__big_left', '__big_right'],
    __big_shr: ['__big_left', '__big_right'],
    __big_num: [],
    __big_of_num: ['__big_left'],
    __big_cmp_num: ['__big_cmp', '__big_of_num'],
    __big_uint: ['__big_low', '__big_ofu', '__big_and', '__big_sub', '__big_left'],
    __big_int: ['__big_low', '__big_of', '__big_uint', '__big_cmp', '__big_sub', '__big_left'],
    __big_hash: [],
    __big_str: ['__radix_str', '__alloc', '__mkstr_scratch'],
  })

  // The heap's top moves back to `to` where one thread owns it.
  const release = (to) => ctx.memory.shared ? '' : `(global.set $__heap (i32.and (i32.add ${to} (i32.const 7)) (i32.const -8)))`

  std['__big_new'] = `(func $__big_new (param $n i32) (result i32)
    (if (i32.gt_u ${get('n')} ${int(MOST + 2)}) (then ${raise(ERR.BIGINT_SIZE)}))
    (call $__alloc (i32.add (i32.const 12) (i32.shl ${get('n')} (i32.const 2)))))`

  // The payload of the magnitude in the cell `p`, `n` limbs of it written, negative where `neg`: the cell's
  // handle, or the value itself where it is small. What was allocated since the cell goes.
  std['__big_done'] = `(func $__big_done (param $p i32) (param $n i32) (param $neg i32) (result i64)
    (local $v i64)
    (block $e (loop $l
      (br_if $e (i32.eqz ${get('n')}))
      (br_if $e (i64.ne ${limb('p', sub(get('n'), int(1)))} (i64.const 0)))
      ${set('n', sub(get('n'), int(1)))}
      (br $l)))
    (if (i32.le_u ${get('n')} (i32.const 2))
      (then
        (if ${get('n')} (then ${set('v', limb('p', int(0)))}))
        (if (i32.eq ${get('n')} (i32.const 2)) (then ${set('v', `(i64.or ${get('v')} (i64.shl ${limb('p', int(1))} (i64.const 32)))`)}))
        (if (i64.lt_u ${get('v')} (i64.add (i64.const 0x4000000000000000) (i64.extend_i32_u ${get('neg')})))
          (then
            ${release(get('p'))}
            (return (if (result i64) ${get('neg')} (then (i64.sub (i64.const 0) ${get('v')})) (else ${get('v')})))))))
    (if (i32.gt_u ${get('n')} ${int(MOST)}) (then ${raise(ERR.BIGINT_SIZE)}))
    (i32.store offset=8 ${get('p')} (i32.or ${get('n')} (i32.shl ${get('neg')} (i32.const 31))))
    ${set('v', `(i64.or (i64.const ${ptrNanHex(PTR.BIGINT, 1)}) (i64.extend_i32_u ${get('p')}))`)}
    (i64.store ${get('p')} ${get('v')})
    ${release(`(i32.add (i32.add ${get('p')} (i32.const 12)) (i32.shl ${get('n')} (i32.const 2)))`)}
    ${get('v')})`

  // A payload's cell: a handle's own, a small value's made for the reading.
  std['__big_cell'] = `(func $__big_cell (param $v i64) (result i32)
    (local $p i32)
    (if (i32.eqz ${small('v')}) (then (return (i32.wrap_i64 ${get('v')}))))
    ${set('p', '(call $__alloc (i32.const 24))')}
    (i32.store offset=8 ${get('p')} (i32.const 0))
    (if (i64.lt_s ${get('v')} (i64.const 0))
      (then (i32.store offset=8 ${get('p')} (i32.const ${SIGN})) ${set('v', `(i64.sub (i64.const 0) ${get('v')})`)}))
    (i64.store offset=12 align=4 ${get('p')} ${get('v')})
    (if (i64.ne ${get('v')} (i64.const 0))
      (then (i32.store offset=8 ${get('p')} (i32.or (i32.load offset=8 ${get('p')})
        (select (i32.const 2) (i32.const 1) (i64.gt_u ${get('v')} (i64.const ${LOW})))))))
    ${get('p')})`

  // A payload's box: a handle is its own (its cell's first word is itself).
  std['__big_box'] = `(func $__big_box (param $v i64) (result f64)
    (local $p i32)
    (if (i32.eqz ${small('v')}) (then (return (f64.reinterpret_i64 ${get('v')}))))
    ${set('p', '(call $__alloc (i32.const 8))')}
    (i64.store ${get('p')} ${get('v')})
    (f64.reinterpret_i64 (i64.or (i64.const ${ptrNanHex(PTR.BIGINT, 0)}) (i64.extend_i32_u ${get('p')}))))`

  // The most limbs a payload takes.
  std['__big_len'] = `(func $__big_len (param $v i64) (result i32)
    (local $p i32)
    (if ${small('v')} (then (return (i32.const 2))))
    ${set('p', `(i32.wrap_i64 ${get('v')})`)}
    ${count('p')})`

  // An i64's payload, and an unsigned one's.
  std['__big_of'] = `(func $__big_of (param $v i64) (result i64)
    (local $p i32) (local $neg i32)
    (if ${small('v')} (then (return ${get('v')})))
    ${set('neg', `(i64.lt_s ${get('v')} (i64.const 0))`)}
    ${set('p', '(call $__big_new (i32.const 2))')}
    (i64.store offset=12 align=4 ${get('p')} (if (result i64) ${get('neg')} (then (i64.sub (i64.const 0) ${get('v')})) (else ${get('v')})))
    (call $__big_done ${get('p')} (i32.const 2) ${get('neg')}))`
  std['__big_ofu'] = `(func $__big_ofu (param $v i64) (result i64)
    (local $p i32)
    (if (i64.eqz (i64.shr_u ${get('v')} (i64.const 62))) (then (return ${get('v')})))
    ${set('p', '(call $__big_new (i32.const 2))')}
    (i64.store offset=12 align=4 ${get('p')} ${get('v')})
    (call $__big_done ${get('p')} (i32.const 2) (i32.const 0)))`

  // A payload's low 64 bits, two's complement.
  std['__big_low'] = `(func $__big_low (param $v i64) (result i64)
    (local $p i32) (local $w i64)
    (if ${small('v')} (then (return ${get('v')})))
    ${set('p', `(i32.wrap_i64 ${get('v')})`)}
    ${set('w', `(i64.load offset=12 align=4 ${get('p')})`)}
    (if (result i64) ${sign('p')} (then (i64.sub (i64.const 0) ${get('w')})) (else ${get('w')})))`

  // Two magnitudes' order: -1, 0 or 1.
  std['__big_mag'] = `(func $__big_mag (param $p i32) (param $q i32) (result i32)
    (local $n i32) (local $m i32) (local $x i64) (local $y i64)
    ${set('n', count('p'))} ${set('m', count('q'))}
    (if (i32.ne ${get('n')} ${get('m')}) (then (return (select (i32.const 1) (i32.const -1) (i32.gt_u ${get('n')} ${get('m')})))))
    (block $e (loop $l
      (br_if $e (i32.eqz ${get('n')}))
      ${set('n', sub(get('n'), int(1)))}
      ${set('x', limb('p', get('n')))} ${set('y', limb('q', get('n')))}
      (if (i64.ne ${get('x')} ${get('y')}) (then (return (select (i32.const 1) (i32.const -1) (i64.gt_u ${get('x')} ${get('y')})))))
      (br $l)))
    (i32.const 0))`

  // Two payloads' order. A handle lies past every small value, on the side of its sign.
  std['__big_cmp'] = `(func $__big_cmp (param $a i64) (param $b i64) (result i32)
    (local $p i32) (local $q i32)
    (if ${small('a', 'b')} (then (return (i32.sub (i64.gt_s ${get('a')} ${get('b')}) (i64.lt_s ${get('a')} ${get('b')})))))
    (if (i64.eq ${get('a')} ${get('b')}) (then (return (i32.const 0))))
    ${set('p', `(i32.wrap_i64 ${get('a')})`)} ${set('q', `(i32.wrap_i64 ${get('b')})`)}
    (if ${small('a')} (then (return (select (i32.const 1) (i32.const -1) ${sign('q')}))))
    (if ${small('b')} (then (return (select (i32.const -1) (i32.const 1) ${sign('p')}))))
    (if (i32.ne ${sign('p')} ${sign('q')}) (then (return (select (i32.const -1) (i32.const 1) ${sign('p')}))))
    (if (result i32) ${sign('p')} (then (call $__big_mag ${get('q')} ${get('p')})) (else (call $__big_mag ${get('p')} ${get('q')}))))`
  std['__big_eq'] = `(func $__big_eq (param $a i64) (param $b i64) (result i32)
    (if (i64.eq ${get('a')} ${get('b')}) (then (return (i32.const 1))))
    (if (i32.or ${small('a')} ${small('b')}) (then (return (i32.const 0))))
    (i32.eqz (call $__big_cmp ${get('a')} ${get('b')})))`

  // a + b, or a - b where `minus`.
  std['__big_sum'] = `(func $__big_sum (param $a i64) (param $b i64) (param $minus i32) (result i64)
    (local $r i32) (local $p i32) (local $q i32) (local $n i32) (local $m i32) (local $i i32) (local $c i32) (local $s i32) (local $t i64)
    ${set('n', '(call $__big_len (local.get $a))')} ${set('m', '(call $__big_len (local.get $b))')}
    ${set('r', `(call $__big_new (i32.add (select ${get('n')} ${get('m')} (i32.gt_u ${get('n')} ${get('m')})) (i32.const 1)))`)}
    ${set('p', '(call $__big_cell (local.get $a))')} ${set('q', '(call $__big_cell (local.get $b))')}
    ${set('s', sign('p'))} ${set('minus', `(i32.xor ${sign('q')} ${get('minus')})`)}
    ;; the greater magnitude first
    ${set('c', '(call $__big_mag (local.get $p) (local.get $q))')}
    (if (i32.lt_s ${get('c')} (i32.const 0))
      (then ${set('i', get('p'))} ${set('p', get('q'))} ${set('q', get('i'))}
        ${set('i', get('s'))} ${set('s', get('minus'))} ${set('minus', get('i'))}))
    ${set('n', count('p'))} ${set('m', count('q'))} ${set('i', int(0))}
    (if (i32.eq ${get('s')} ${get('minus')})
      (then
        ${upTo('i', get('n'), `${set('t', `(i64.add (i64.add ${get('t')} ${limb('p', get('i'))}) ${limbIn('q', get('i'), 'm')})`)}
        ${put('r', get('i'), get('t'))} ${set('t', `(i64.shr_u ${get('t')} (i64.const 32))`)}`)}
        ${put('r', get('n'), get('t'))}
        (return (call $__big_done ${get('r')} (i32.add ${get('n')} (i32.const 1)) ${get('s')}))))
    (if (i32.eqz ${get('c')}) (then (return (call $__big_done ${get('r')} (i32.const 0) (i32.const 0)))))
    ${upTo('i', get('n'), `${set('t', `(i64.sub (i64.add ${get('t')} ${limb('p', get('i'))}) ${limbIn('q', get('i'), 'm')})`)}
      ${put('r', get('i'), get('t'))} ${set('t', `(i64.shr_s ${get('t')} (i64.const 32))`)}`, 'd')}
    (call $__big_done ${get('r')} ${get('n')} ${get('s')}))`
  for (const [i, name] of ['add', 'sub'].entries())
    std[`__big_${name}`] = `(func $__big_${name} (param $a i64) (param $b i64) (result i64)
    (local $v i64)
    ${set('v', `(i64.${name} ${get('a')} ${get('b')})`)}
    (if (i32.and ${small('a', 'b')} ${small('v')}) (then (return ${get('v')})))
    (call $__big_sum ${get('a')} ${get('b')} (i32.const ${i})))`

  const abs = (l) => `(i64.sub (i64.xor ${get(l)} (i64.shr_s ${get(l)} (i64.const 63))) (i64.shr_s ${get(l)} (i64.const 63)))`
  std['__big_mul'] = `(func $__big_mul (param $a i64) (param $b i64) (result i64)
    (local $r i32) (local $p i32) (local $q i32) (local $n i32) (local $m i32) (local $i i32) (local $j i32) (local $x i64) (local $t i64)
    (if ${small('a', 'b')} (then
      (if (i64.ge_u (i64.add (i64.clz ${abs('a')}) (i64.clz ${abs('b')})) (i64.const 66)) (then (return (i64.mul ${get('a')} ${get('b')}))))))
    ${set('r', '(call $__big_new (i32.add (call $__big_len (local.get $a)) (call $__big_len (local.get $b))))')}
    ${set('p', '(call $__big_cell (local.get $a))')} ${set('q', '(call $__big_cell (local.get $b))')}
    ${set('n', count('p'))} ${set('m', count('q'))}
    (memory.fill (i32.add ${get('r')} (i32.const 12)) (i32.const 0) (i32.shl (i32.add ${get('n')} ${get('m')}) (i32.const 2)))
    ${upTo('i', get('n'), `${set('x', limb('p', get('i')))} ${set('t', big(0))} ${set('j', int(0))}
      ${upTo('j', get('m'), `${set('t', `(i64.add (i64.add (i64.mul ${get('x')} ${limb('q', get('j'))}) ${limb('r', add(get('i'), get('j')))}) ${get('t')})`)}
        ${put('r', add(get('i'), get('j')), get('t'))} ${set('t', `(i64.shr_u ${get('t')} (i64.const 32))`)}`, 'm')}
      ${put('r', add(get('i'), get('m')), get('t'))}`)}
    (call $__big_done ${get('r')} (i32.add ${get('n')} ${get('m')}) (i32.xor ${sign('p')} ${sign('q')})))`

  // a / b, or a % b where `rem`: Knuth's algorithm D (The Art of Computer Programming 4.3.1) over 32-bit digits.
  // The quotient's cell or the remainder's comes first; the other digits stand behind it and go.
  std['__big_divide'] = `(func $__big_divide (param $a i64) (param $b i64) (param $rem i32) (result i64)
    (local $r i32) (local $u i32) (local $v i32) (local $p i32) (local $q i32) (local $n i32) (local $m i32) (local $i i32) (local $j i32) (local $s i64)
    (local $h i64) (local $g i64) (local $x i64) (local $t i64) (local $c i64) (local $w i64)
    (if (i64.eqz ${get('b')}) (then ${raise(ERR.BIGINT_DIVIDE_ZERO)}))
    (if ${small('a', 'b')} (then (return (if (result i64) ${get('rem')}
      (then (i64.rem_s ${get('a')} ${get('b')})) (else (call $__big_of (i64.div_s ${get('a')} ${get('b')})))))))
    ${set('r', '(call $__big_new (i32.add (call $__big_len (local.get $a)) (i32.const 1)))')}
    ${set('p', '(call $__big_cell (local.get $a))')} ${set('q', '(call $__big_cell (local.get $b))')}
    ${set('m', count('p'))} ${set('n', count('q'))}
    (if (i32.lt_s (call $__big_mag ${get('p')} ${get('q')}) (i32.const 0))
      (then ${set('t', '(call $__big_done (local.get $r) (i32.const 0) (i32.const 0))')}
        (return (select ${get('a')} (i64.const 0) ${get('rem')}))))
    (if (i32.eq ${get('n')} (i32.const 1))
      (then
        ${set('x', limb('q', int(0)))} ${set('i', get('m'))}
        (block $e (loop $l
          (br_if $e (i32.eqz ${get('i')}))
          ${set('i', sub(get('i'), int(1)))}
          ${set('t', `(i64.or (i64.shl ${get('t')} (i64.const 32)) ${limb('p', get('i'))})`)}
          ${put('r', get('i'), `(i64.div_u ${get('t')} ${get('x')})`)}
          ${set('t', `(i64.rem_u ${get('t')} ${get('x')})`)}
          (br $l)))
        (if ${get('rem')} (then ${put('r', int(0), get('t'))} (return (call $__big_done ${get('r')} (i32.const 1) ${sign('p')}))))
        (return (call $__big_done ${get('r')} ${get('m')} (i32.xor ${sign('p')} ${sign('q')})))))
    ;; the divisor shifted until its top digit's top bit is set, the dividend as far
    ${set('s', `(i64.sub (i64.clz ${limb('q', sub(get('n'), int(1)))}) (i64.const 32))`)}
    ${set('u', get('r'))}
    (if (i32.eqz ${get('rem')}) (then ${set('u', `(call $__alloc (i32.add (i32.const 16) (i32.shl ${get('m')} (i32.const 2))))`)}))
    ${set('v', `(call $__alloc (i32.add (i32.const 12) (i32.shl ${get('n')} (i32.const 2))))`)}
    ${upTo('i', get('n'), `${set('t', `(i64.or (i64.shl ${limb('q', get('i'))} ${get('s')}) ${get('c')})`)}
      ${put('v', get('i'), get('t'))} ${set('c', `(i64.shr_u ${get('t')} (i64.const 32))`)}`, 'v')}
    ${set('i', int(0))} ${set('c', big(0))}
    ${upTo('i', get('m'), `${set('t', `(i64.or (i64.shl ${limb('p', get('i'))} ${get('s')}) ${get('c')})`)}
      ${put('u', get('i'), get('t'))} ${set('c', `(i64.shr_u ${get('t')} (i64.const 32))`)}`, 'u')}
    ${put('u', get('m'), get('c'))}
    ${set('h', limb('v', sub(get('n'), int(1))))} ${set('g', limb('v', sub(get('n'), int(2))))}
    ${set('j', sub(get('m'), get('n')))}
    (block $je (loop $jl
      ;; a digit from the top two of the dividend, put right by the next (at most twice)
      ${set('t', `(i64.or (i64.shl ${limb('u', add(get('j'), get('n')))} (i64.const 32)) ${limb('u', sub(add(get('j'), get('n')), int(1)))})`)}
      ${set('x', `(i64.div_u ${get('t')} ${get('h')})`)}
      ${set('w', `(i64.sub ${get('t')} (i64.mul ${get('x')} ${get('h')}))`)}
      (block $ce (loop $cl
        (br_if $ce (i32.eqz (i32.or (i64.gt_u ${get('x')} (i64.const ${LOW}))
          (i64.gt_u (i64.mul ${get('x')} ${get('g')}) (i64.or (i64.shl ${get('w')} (i64.const 32)) ${limb('u', sub(add(get('j'), get('n')), int(2)))})))))
        ${set('x', `(i64.sub ${get('x')} (i64.const 1))`)}
        ${set('w', `(i64.add ${get('w')} ${get('h')})`)}
        (br_if $cl (i64.le_u ${get('w')} (i64.const ${LOW})))))
      ${set('i', int(0))} ${set('c', big(0))} ${set('w', big(0))}
      ${upTo('i', get('n'), `${set('t', `(i64.add (i64.mul ${get('x')} ${limb('v', get('i'))}) ${get('c')})`)}
        ${set('c', `(i64.shr_u ${get('t')} (i64.const 32))`)}
        ${set('t', `(i64.add (i64.sub ${limb('u', add(get('i'), get('j')))} (i64.and ${get('t')} (i64.const ${LOW}))) ${get('w')})`)}
        ${put('u', add(get('i'), get('j')), get('t'))} ${set('w', `(i64.shr_s ${get('t')} (i64.const 32))`)}`, 's')}
      ${set('t', `(i64.add (i64.sub ${limb('u', add(get('j'), get('n')))} ${get('c')}) ${get('w')})`)}
      ${put('u', add(get('j'), get('n')), get('t'))}
      ;; one too many: the divisor added back
      (if (i64.lt_s ${get('t')} (i64.const 0))
        (then
          ${set('x', `(i64.sub ${get('x')} (i64.const 1))`)} ${set('i', int(0))} ${set('c', big(0))}
          ${upTo('i', get('n'), `${set('t', `(i64.add (i64.add ${limb('u', add(get('i'), get('j')))} ${limb('v', get('i'))}) ${get('c')})`)}
            ${put('u', add(get('i'), get('j')), get('t'))} ${set('c', `(i64.shr_u ${get('t')} (i64.const 32))`)}`, 'b')}
          ${put('u', add(get('j'), get('n')), `(i64.add ${limb('u', add(get('j'), get('n')))} ${get('c')})`)}))
      (if (i32.eqz ${get('rem')}) (then ${put('r', get('j'), get('x'))}))
      (br_if $je (i32.eqz ${get('j')}))
      ${set('j', sub(get('j'), int(1)))}
      (br $jl)))
    (if (i32.eqz ${get('rem')})
      (then (return (call $__big_done ${get('r')} (i32.add (i32.sub ${get('m')} ${get('n')}) (i32.const 1)) (i32.xor ${sign('p')} ${sign('q')})))))
    ;; the remainder shifted back
    ${set('i', get('n'))} ${set('c', big(0))}
    (block $re (loop $rl
      (br_if $re (i32.eqz ${get('i')}))
      ${set('i', sub(get('i'), int(1)))}
      ${set('t', `(i64.or (i64.shl ${get('c')} (i64.const 32)) ${limb('r', get('i'))})`)}
      ${set('c', limb('r', get('i')))}
      ${put('r', get('i'), `(i64.shr_u ${get('t')} ${get('s')})`)}
      (br $rl)))
    (call $__big_done ${get('r')} ${get('n')} ${sign('p')}))`
  std['__big_div'] = '(func $__big_div (param $a i64) (param $b i64) (result i64) (call $__big_divide (local.get $a) (local.get $b) (i32.const 0)))'
  std['__big_rem'] = '(func $__big_rem (param $a i64) (param $b i64) (result i64) (call $__big_divide (local.get $a) (local.get $b) (i32.const 1)))'

  // a & b, a | b and a ^ b (`op` 0, 1, 2), a negative one's limbs its two's complement's.
  const word = (l, p, n, s, c) => `${set(l, limbIn(p, get('i'), n))}
      (if ${get(s)} (then ${set(l, `(i64.add (i64.xor ${get(l)} (i64.const ${LOW})) ${get(c)})`)} ${set(c, `(i64.shr_u ${get(l)} (i64.const 32))`)}))`
  const joined = (a, b, t) => `(if (result ${t}) (i32.eqz ${get('op')}) (then (${t}.and ${a} ${b}))
      (else (if (result ${t}) (i32.eq ${get('op')} (i32.const 1)) (then (${t}.or ${a} ${b})) (else (${t}.xor ${a} ${b})))))`
  std['__big_bits'] = `(func $__big_bits (param $a i64) (param $b i64) (param $op i32) (result i64)
    (local $r i32) (local $p i32) (local $q i32) (local $n i32) (local $m i32) (local $k i32) (local $i i32) (local $s i32) (local $z i32) (local $neg i32)
    (local $x i64) (local $y i64) (local $c i64) (local $d i64) (local $e i64)
    ${set('n', '(call $__big_len (local.get $a))')} ${set('m', '(call $__big_len (local.get $b))')}
    ${set('k', `(i32.add (select ${get('n')} ${get('m')} (i32.gt_u ${get('n')} ${get('m')})) (i32.const 1))`)}
    ${set('r', `(call $__big_new ${get('k')})`)}
    ${set('p', '(call $__big_cell (local.get $a))')} ${set('q', '(call $__big_cell (local.get $b))')}
    ${set('n', count('p'))} ${set('m', count('q'))} ${set('s', sign('p'))} ${set('z', sign('q'))}
    ${set('neg', joined(get('s'), get('z'), 'i32'))}
    ${set('c', big(1))} ${set('d', big(1))} ${set('e', big(1))}
    ${upTo('i', get('k'), `${word('x', 'p', 'n', 's', 'c')}
      ${word('y', 'q', 'm', 'z', 'd')}
      ${set('x', `(i64.and ${joined(get('x'), get('y'), 'i64')} (i64.const ${LOW}))`)}
      (if ${get('neg')} (then ${set('x', `(i64.add (i64.xor ${get('x')} (i64.const ${LOW})) ${get('e')})`)} ${set('e', `(i64.shr_u ${get('x')} (i64.const 32))`)}))
      ${put('r', get('i'), get('x'))}`)}
    (call $__big_done ${get('r')} ${get('k')} ${get('neg')}))`
  for (const [i, name] of ['and', 'or', 'xor'].entries())
    std[`__big_${name}`] = `(func $__big_${name} (param $a i64) (param $b i64) (result i64)
    (if ${small('a', 'b')} (then (return (i64.${name} ${get('a')} ${get('b')}))))
    (call $__big_bits ${get('a')} ${get('b')} (i32.const ${i})))`

  // a * 2^n for a count that is a word.
  std['__big_left'] = `(func $__big_left (param $a i64) (param $n i64) (result i64)
    (local $r i32) (local $p i32) (local $w i32) (local $m i32) (local $i i32) (local $t i64)
    (if (i64.eqz ${get('a')}) (then (return (i64.const 0))))
    (if (i64.lt_u ${get('n')} (i64.const 62))
      (then
        ${set('t', `(i64.shl ${get('a')} ${get('n')})`)}
        (if (i32.and ${small('a', 't')} (i64.eq (i64.shr_s ${get('t')} ${get('n')}) ${get('a')})) (then (return ${get('t')})))))
    (if (i64.gt_u ${get('n')} (i64.const ${MOST * 32})) (then ${raise(ERR.BIGINT_SIZE)}))
    ${set('w', `(i32.wrap_i64 (i64.shr_u ${get('n')} (i64.const 5)))`)} ${set('n', `(i64.and ${get('n')} (i64.const 31))`)}
    ${set('r', `(call $__big_new (i32.add (i32.add (call $__big_len ${get('a')}) ${get('w')}) (i32.const 1)))`)}
    ${set('p', '(call $__big_cell (local.get $a))')} ${set('m', count('p'))}
    (memory.fill (i32.add ${get('r')} (i32.const 12)) (i32.const 0) (i32.shl ${get('w')} (i32.const 2)))
    ${set('t', big(0))}
    ${upTo('i', get('m'), `${set('t', `(i64.or (i64.shl ${limb('p', get('i'))} ${get('n')}) ${get('t')})`)}
      ${put('r', add(get('i'), get('w')), get('t'))} ${set('t', `(i64.shr_u ${get('t')} (i64.const 32))`)}`)}
    ${put('r', add(get('m'), get('w')), get('t'))}
    (call $__big_done ${get('r')} (i32.add (i32.add ${get('m')} ${get('w')}) (i32.const 1)) ${sign('p')}))`

  // floor(a / 2^n) for a count that is a word.
  std['__big_right'] = `(func $__big_right (param $a i64) (param $n i64) (result i64)
    (local $r i32) (local $p i32) (local $w i32) (local $m i32) (local $i i32) (local $neg i32) (local $t i64) (local $lost i64)
    (if ${small('a')} (then (return (i64.shr_s ${get('a')} (select ${get('n')} (i64.const 63) (i64.lt_u ${get('n')} (i64.const 63)))))))
    ${set('p', `(i32.wrap_i64 ${get('a')})`)} ${set('m', count('p'))} ${set('neg', sign('p'))}
    (if (i64.ge_u (i64.shr_u ${get('n')} (i64.const 5)) (i64.extend_i32_u ${get('m')})) (then (return (i64.sub (i64.const 0) (i64.extend_i32_u ${get('neg')})))))
    ${set('w', `(i32.wrap_i64 (i64.shr_u ${get('n')} (i64.const 5)))`)} ${set('n', `(i64.and ${get('n')} (i64.const 31))`)}
    ${set('r', `(call $__big_new (i32.add (i32.sub ${get('m')} ${get('w')}) (i32.const 1)))`)}
    (if ${get('neg')} (then
      ${upTo('i', get('w'), set('lost', `(i64.or ${get('lost')} ${limb('p', get('i'))})`), 'o')}
      ${set('lost', `(i64.or ${get('lost')} (i64.and ${limb('p', get('w'))} (i64.sub (i64.shl (i64.const 1) ${get('n')}) (i64.const 1))))`)}))
    ${set('m', sub(get('m'), get('w')))} ${set('i', int(0))} ${set('p', `(i32.add ${get('p')} (i32.shl ${get('w')} (i32.const 2)))`)}
    ;; a value below zero rounds down: a bit lost is one more of the magnitude
    ${set('lost', `(i64.extend_i32_u (i64.ne ${get('lost')} (i64.const 0)))`)}
    ${upTo('i', get('m'), `${set('t', `(i64.shl ${limbIn('p', add(get('i'), int(1)), 'm')} (i64.const 32))`)}
      ${set('t', `(i64.add (i64.and (i64.shr_u (i64.or ${get('t')} ${limb('p', get('i'))}) ${get('n')}) (i64.const ${LOW})) ${get('lost')})`)}
      ${put('r', get('i'), get('t'))} ${set('lost', `(i64.shr_u ${get('t')} (i64.const 32))`)}`)}
    ${put('r', get('m'), get('lost'))}
    (call $__big_done ${get('r')} (i32.add ${get('m')} (i32.const 1)) ${get('neg')}))`

  // The shifts of the language: a negative count goes the other way, a handle is past every value's bits.
  for (const [name, there, back] of [['shl', 'left', 'right'], ['shr', 'right', 'left']])
    std[`__big_${name}`] = `(func $__big_${name} (param $a i64) (param $n i64) (result i64)
    (if (i32.eqz ${small('n')}) (then ${set('n', `(select (i64.const -0x3fffffffffffffff) (i64.const 0x3fffffffffffffff) (i32.shr_u (i32.load offset=8 (i32.wrap_i64 ${get('n')})) (i32.const 31)))`)}))
    (if (result i64) (i64.lt_s ${get('n')} (i64.const 0))
      (then (call $__big_${back} ${get('a')} (i64.sub (i64.const 0) ${get('n')})))
      (else (call $__big_${there} ${get('a')} ${get('n')}))))`

  // The nearest double, a tie to the even one: the top 64 bits, their last one set where a bit below them is.
  std['__big_num'] = `(func $__big_num (param $v i64) (result f64)
    (local $p i32) (local $n i32) (local $i i32) (local $s i64) (local $t i64) (local $u i64) (local $e i32) (local $f f64)
    (if ${small('v')} (then (return (f64.convert_i64_s ${get('v')}))))
    ${set('p', `(i32.wrap_i64 ${get('v')})`)} ${set('n', count('p'))}
    (if (i32.gt_u ${get('n')} (i32.const 32)) (then (return (select (f64.const -inf) (f64.const inf) ${sign('p')}))))
    ${set('t', `(i64.or (i64.shl ${limb('p', sub(get('n'), int(1)))} (i64.const 32)) ${limb('p', sub(get('n'), int(2)))})`)}
    ${set('s', `(i64.clz ${get('t')})`)} ${set('t', `(i64.shl ${get('t')} ${get('s')})`)}
    ${set('e', `(i32.sub (i32.shl (i32.sub ${get('n')} (i32.const 2)) (i32.const 5)) (i32.wrap_i64 ${get('s')}))`)}
    (if (i32.gt_u ${get('n')} (i32.const 2)) (then
      ${set('u', `(i64.shl ${limb('p', sub(get('n'), int(3)))} ${get('s')})`)}
      ${set('t', `(i64.or ${get('t')} (i64.shr_u ${get('u')} (i64.const 32)))`)} ${set('u', `(i64.and ${get('u')} (i64.const ${LOW}))`)}
      ${upTo('i', sub(get('n'), int(3)), set('u', `(i64.or ${get('u')} ${limb('p', get('i'))})`))}
      ${set('t', `(i64.or ${get('t')} (i64.extend_i32_u (i64.ne ${get('u')} (i64.const 0))))`)}))
    ${set('f', `(f64.mul (f64.convert_i64_u ${get('t')}) (f64.reinterpret_i64 (i64.shl (i64.extend_i32_s (i32.add ${get('e')} (i32.const 1023))) (i64.const 52))))`)}
    (select (f64.neg ${get('f')}) ${get('f')} ${sign('p')}))`

  // The payload of a whole Number.
  std['__big_of_num'] = `(func $__big_of_num (param $n f64) (result i64)
    (local $b i64) (local $m i64)
    (if (f64.lt (f64.abs ${get('n')}) (f64.const 4611686018427387904)) (then (return (i64.trunc_f64_s ${get('n')}))))
    ${set('b', `(i64.reinterpret_f64 ${get('n')})`)}
    ${set('m', `(i64.or (i64.and ${get('b')} (i64.const 0xfffffffffffff)) (i64.const 0x10000000000000))`)}
    (if (i64.lt_s ${get('b')} (i64.const 0)) (then ${set('m', `(i64.sub (i64.const 0) ${get('m')})`)}))
    (call $__big_left ${get('m')} (i64.sub (i64.and (i64.shr_u ${get('b')} (i64.const 52)) (i64.const 0x7ff)) (i64.const 1075))))`

  // A payload against a Number, exactly (ES2024 7.2.13 step 4): -1, 0, 1, or NaN beside NaN.
  std['__big_cmp_num'] = `(func $__big_cmp_num (param $x i64) (param $y f64) (result f64)
    (local $t f64) (local $c i32)
    (if (f64.ne ${get('y')} ${get('y')}) (then (return (f64.const nan))))
    (if (f64.eq (f64.abs ${get('y')}) (f64.const inf)) (then (return (f64.neg (f64.copysign (f64.const 1) ${get('y')})))))
    ${set('t', `(f64.trunc ${get('y')})`)}
    ${set('c', `(call $__big_cmp ${get('x')} (call $__big_of_num ${get('t')}))`)}
    (if ${get('c')} (then (return (f64.convert_i32_s ${get('c')}))))
    (f64.convert_i32_s (i32.sub (f64.lt ${get('y')} ${get('t')}) (f64.gt ${get('y')} ${get('t')}))))`

  // BigInt.asUintN and BigInt.asIntN.
  std['__big_uint'] = `(func $__big_uint (param $bits i32) (param $v i64) (result i64)
    (if (i32.eqz ${get('bits')}) (then (return (i64.const 0))))
    (if (i32.le_u ${get('bits')} (i32.const 64))
      (then (return (call $__big_ofu (i64.and (call $__big_low ${get('v')}) (i64.shr_u (i64.const -1) (i64.extend_i32_u (i32.sub (i32.const 64) ${get('bits')}))))))))
    (if (i32.and ${small('v')} (i64.ge_s ${get('v')} (i64.const 0))) (then (return ${get('v')})))
    (call $__big_and ${get('v')} (call $__big_sub (call $__big_left (i64.const 1) (i64.extend_i32_u ${get('bits')})) (i64.const 1))))`
  std['__big_int'] = `(func $__big_int (param $bits i32) (param $v i64) (result i64)
    (local $s i64)
    (if (i32.eqz ${get('bits')}) (then (return (i64.const 0))))
    (if (i32.le_u ${get('bits')} (i32.const 64))
      (then
        ${set('s', `(i64.extend_i32_u (i32.sub (i32.const 64) ${get('bits')}))`)}
        (return (call $__big_of (i64.shr_s (i64.shl (call $__big_low ${get('v')}) ${get('s')}) ${get('s')})))))
    (if ${small('v')} (then (return ${get('v')})))
    ${set('v', `(call $__big_uint ${get('bits')} ${get('v')})`)}
    (if (i32.lt_s (call $__big_cmp ${get('v')} (call $__big_left (i64.const 1) (i64.extend_i32_u (i32.sub ${get('bits')} (i32.const 1))))) (i32.const 0)) (then (return ${get('v')})))
    (call $__big_sub ${get('v')} (call $__big_left (i64.const 1) (i64.extend_i32_u ${get('bits')}))))`

  // A word a payload hashes by: a small one's own, a handle's limbs mixed.
  std['__big_hash'] = `(func $__big_hash (param $v i64) (result i64)
    (local $p i32) (local $n i32) (local $i i32) (local $h i64)
    (if ${small('v')} (then (return ${get('v')})))
    ${set('p', `(i32.wrap_i64 ${get('v')})`)} ${set('n', count('p'))}
    ${set('h', `(i64.load32_u offset=8 ${get('p')})`)}
    ${upTo('i', get('n'), set('h', `(i64.xor (i64.mul ${get('h')} (i64.const 0x100000001b3)) ${limb('p', get('i'))})`))}
    ${get('h')})`

  // The digits in a radix, as many of them from each division as a limb holds.
  std['__big_str'] = `(func $__big_str (param $v i64) (param $radix i32) (result f64)
    (local $p i32) (local $q i32) (local $n i32) (local $i i32) (local $k i32) (local $per i32) (local $buf i32) (local $at i32) (local $dg i32) (local $room i32)
    (local $r i64) (local $c i64) (local $t i64)
    (if (i32.or ${small('v')} (i32.gt_u (i32.sub ${get('radix')} (i32.const 2)) (i32.const 34))) (then (return (call $__radix_str ${get('v')} ${get('radix')}))))
    ${set('p', `(i32.wrap_i64 ${get('v')})`)} ${set('n', count('p'))}
    ${set('r', `(i64.extend_i32_u ${get('radix')})`)} ${set('c', get('r'))} ${set('per', int(1))}
    (block $ce (loop $cl
      ${set('t', `(i64.mul ${get('c')} ${get('r')})`)}
      (br_if $ce (i64.gt_u ${get('t')} (i64.const ${LOW})))
      ${set('c', get('t'))} ${step('per')}
      (br $cl)))
    ;; a digit holds at least the whole bits of the radix
    ${set('room', `(i32.shl (i32.add (i32.div_u (i32.shl ${get('n')} (i32.const 5)) (i32.sub (i32.const 31) (i32.clz ${get('radix')}))) (i32.const 12)) (i32.const 1))`)}
    ${set('buf', `(call $__alloc ${get('room')})`)}
    ${set('at', `(i32.add ${get('buf')} ${get('room')})`)}
    ${set('q', `(call $__alloc (i32.add (i32.const 12) (i32.shl ${get('n')} (i32.const 2))))`)}
    (memory.copy (i32.add ${get('q')} (i32.const 12)) (i32.add ${get('p')} (i32.const 12)) (i32.shl ${get('n')} (i32.const 2)))
    (loop $l
      ${set('t', big(0))} ${set('i', get('n'))}
      (block $de (loop $dl
        (br_if $de (i32.eqz ${get('i')}))
        ${set('i', sub(get('i'), int(1)))}
        ${set('t', `(i64.or (i64.shl ${get('t')} (i64.const 32)) ${limb('q', get('i'))})`)}
        ${put('q', get('i'), `(i64.div_u ${get('t')} ${get('c')})`)}
        ${set('t', `(i64.rem_u ${get('t')} ${get('c')})`)}
        (br $dl)))
      (if (i64.eqz ${limb('q', sub(get('n'), int(1)))}) (then ${set('n', sub(get('n'), int(1)))}))
      ${set('k', int(0))}
      (block $ge (loop $gl
        ;; the last chunk ends where its digits do
        (br_if $ge (select (i64.eqz ${get('t')}) (i32.ge_u ${get('k')} ${get('per')}) (i32.eqz ${get('n')})))
        ${set('dg', `(i32.wrap_i64 (i64.rem_u ${get('t')} ${get('r')}))`)} ${set('t', `(i64.div_u ${get('t')} ${get('r')})`)}
        ${set('at', sub(get('at'), int(2)))}
        (i32.store16 ${get('at')} (select (i32.add ${get('dg')} (i32.const 48)) (i32.add ${get('dg')} (i32.const 87)) (i32.lt_u ${get('dg')} (i32.const 10))))
        ${step('k')}
        (br $gl)))
      (br_if $l ${get('n')}))
    (if ${sign('p')} (then ${set('at', sub(get('at'), int(2)))} (i32.store16 ${get('at')} (i32.const 45))))
    ${set('k', `(i32.sub (i32.add ${get('buf')} ${get('room')}) ${get('at')})`)}
    (memory.copy ${get('buf')} ${get('at')} ${get('k')})
    (call $__mkstr_scratch ${get('buf')} (i32.shr_u ${get('k')} (i32.const 1))))`
}
