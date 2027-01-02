/**
 * Insertion-ordered tables: the storage of every Set and Map.
 *
 * A table is two pieces (layout.js TABLE). Its header stays where it was made:
 * the address in a pointer is the table's identity, no growth leaves a stub and
 * no reader follows one. It names the block, which a growth replaces:
 *
 *   header = [props: 8][size: 4][cap: 4] off: [entries: 4][used: 4][buckets: 4][free: 4]
 *   block  = [entries: ecap × E][buckets: cap × 4]
 *   cap buckets (a power of two), E bytes an entry (16 a Set's, 24 a Map's),
 *   ecap = cap − cap·(8 − k)/8 − 1, k = 4 in a program, 2 at its speed tier, 6 in
 *   compact collections and at the size tier
 *
 * A table is made with its first block behind its header, in one piece. Entries sit
 * in insertion order at the front of the block, each in the layout the walkers read
 * (`[seq<<32 | hash][key]`, a Map's value beside). A bucket holds its entry's index
 * plus one under the top six bits of the entry's hash (0 is an empty bucket),
 * so a probe reads an entry only where those bits agree. A delete leaves the
 * entry where it stands, its key the tombstone (TOMB_NAN). The speed tier
 * closes the bucket's gap by backward shift, so
 * a probe of a churned table ends where its live keys do; the size tier
 * leaves the bucket pointing at the tombstone, which matches no key (the
 * buckets filled never outnumber the entries appended). Enumeration walks
 * the appended entries in order past the tombstones, with no sort; past them the
 * block is whatever the memory held, and nobody reads it.
 * An append past the last usable entry lays the live entries, still in order, into a
 * new block of twice the buckets (or as many, when half the entries are tombstones);
 * a block at the heap top grows where it stands instead (`__ord_grow`).
 *
 * At most ecap entries, and so at most ecap buckets, are ever filled: an
 * empty bucket ends every probe. A program's table keeps fewer than half its
 * buckets full, so a probe that misses ends after a bucket or two. The
 * compiler's own artifact (`compactCollections`, the build that also drops a
 * dictionary's probe lane) keeps its tables three in four full: its memory is
 * the hosted compiler's, held to a bound. So does the size tier.
 *
 * A table the module made as it started is saved whole before its round's
 * first write (core/durable-log.js `__durable_ord_snap`), its header and its block: a
 * found key's value, a slot handed out for one, an insertion, a delete's tombstone, a
 * clear, a growth, the find of a statement that may store. The reset copies both back,
 * so it reads as it started.
 *
 * @module collection/ordered
 */

import { TOMB_NAN, UNDEF_NAN, numberNanIR } from '../../src/ir.js'
import print from 'watr/print'
import { ctx, PTR, LAYOUT } from '../../src/ctx.js'
import { STR_HCACHE_BIT, TABLE, ordEntries as ordEntriesAt } from '../../layout.js'
import { durableTblSnapIR, hasDurableReset, heapResetWat } from './durable.js'
import { arrayKeysOn, keyArmsOn } from './identity.js'

const TAG = 0xFC000000 | 0      // a bucket's hash bits
const IDX = 0x03FFFFFF          // a bucket's entry index plus one (TABLE_MAX buckets hold fewer entries)
const GROW_QUAD_CAP = 8192      // past it a table quadruples (module/collection/upsert.js nextCapIR)

// The geometry (layout.js): a program's table fills half its buckets less one,
// a quarter at the speed tier (`tableLoad` 2): a find walks a run of taken
// buckets before it reaches its key or an empty one, and a bucket is four bytes
// beside an entry's 16 or 24, so a sparser index shortens every probe for a
// quarter more memory a Map's entry, a third a Set's (mapint, a breadth-first
// search over integer-keyed Maps, 2.65 to 2.11 ms). The compact collections of the compiler's own artifact
// (upsert.js collectionLaneBytes reads the same flag) and the size tier fill
// three in four.
const load = () => ctx.transform.compactCollections || ctx.transform.optimize?.leanRuntime ? 6
  : ctx.transform.optimize?.tableLoad === 2 ? 2 : 4
const constOf = (w) => { const c = /^\(i32\.const (-?\d+)\)$/.exec(w); return c ? +c[1] : null }
/** The usable entries of a table of `cap` buckets. */
export const ordEntries = (cap) => ordEntriesAt(cap, load())
/** The buckets a new table starts with: the entries a half-full one of `cap` holds. */
export const ordInitCap = (cap) => load() === 2 ? cap * 2 : cap
// `load` eighths of `n` as WAT: a quarter, a half, three quarters
const share = (n) => load() === 6 ? `(i32.sub ${n} (i32.shr_u ${n} (i32.const 2)))` : `(i32.shr_u ${n} (i32.const ${load() === 2 ? 2 : 1}))`
/** The same as an i32 WAT expression, of a constant or a runtime value. */
export const ordEntriesWat = (cap) => {
  const c = constOf(cap)
  return c != null ? `(i32.const ${ordEntries(c)})` : `(i32.sub ${share(cap)} (i32.const 1))`
}
/** The bytes of a block of `cap` buckets and `es`-byte entries. */
export const ordBytesWat = (cap, es) => `(i32.add (i32.mul ${ordEntriesWat(cap)} ${es}) (i32.shl ${cap} (i32.const 2)))`
/** The words of the header at `off`: its entries' address, the entries appended, its buckets' address; its buckets' count. */
export const ordFirstWat = (off) => `(i32.load ${off})`
export const ordUsedWat = (off) => `(i32.load offset=${TABLE.USED} ${off})`
export const ordIndexWat = (off) => `(i32.load offset=${TABLE.INDEX} ${off})`
export const ordCapWat = (off) => `(i32.load (i32.sub ${off} (i32.const 4)))`
/** The buckets of the smallest table that holds `n` entries, at least `floor` (a
 *  power of two): `$__ord_cap`, which every seeded and copied table sizes by.
 *  Half full, the power of two at least 2(n + 1), a quarter at least 4(n + 1);
 *  three in four full, at least 4(n + 1)/3, or two buckets for one entry. */
export const genOrdCap = (floor) => {
  const pow2 = (t) => `(i32.shl (i32.const 1) (i32.sub (i32.const 32) (i32.clz (i32.sub ${t} (i32.const 1)))))`
  const c = load() === 6
    ? `(select (i32.const 2) ${pow2('(i32.div_u (i32.add (i32.shl (i32.add (local.get $n) (i32.const 1)) (i32.const 2)) (i32.const 2)) (i32.const 3))')} (i32.le_u (local.get $n) (i32.const 1)))`
    : pow2(`(i32.shl (i32.add (local.get $n) (i32.const 1)) (i32.const ${load() === 2 ? 2 : 1}))`)
  return `(func $__ord_cap (param $n i32) (result i32)
    (local $c i32)
    (local.set $c ${c})
    (select (i32.const ${floor}) (local.get $c) (i32.gt_u (i32.const ${floor}) (local.get $c))))`
}

// The table at `$off` saved for the reset before its first write of a round
// (collection/durable.js durableTblSnapIR): a table the call made pays the compare.
const saveTable = (es) => durableTblSnapIR('off', `(i32.const ${es})`, '$__durable_ord_snap')

const offOf = (recv) => `(i32.wrap_i64 (local.get ${recv}))`

// What a probe reads of the header: its entries, its buckets, their count less one.
const geometry = `(local.set $ent ${ordFirstWat('(local.get $off)')})
    (local.set $ix ${ordIndexWat('(local.get $off)')})
    (local.set $m (i32.sub ${ordCapWat('(local.get $off)')} (i32.const 1)))`

// An inserted key of -0 is stored as +0, as Map.prototype.set and
// Set.prototype.add store it (ECMA-262 CanonicalizeKeyedCollectionKey): the
// probe finds either zero (SameValueZero), a walk hands out +0.
const keyStore = `(i64.store offset=8 (local.get $slot)
          (select (i64.const 0) (local.get $key) (i64.eq (local.get $key) (i64.const 0x8000000000000000))))`
// (no string or atom reads as -0)
const keyStoreOf = (form) => form?.key === 'str' ? '(i64.store offset=8 (local.get $slot) (local.get $key))' : keyStore
const bucketAt = (b) => `(i32.add (local.get $ix) (i32.shl ${b} (i32.const 2)))`
const entryOf = (w, es) => `(i32.add (local.get $ent) (i32.mul (i32.sub (i32.and ${w} (i32.const ${IDX})) (i32.const 1)) (i32.const ${es})))`

// The probe: from the key's home bucket to the bucket of its entry ($slot set,
// `onHit` runs) or to the first empty bucket ($b names it, the block falls
// through to what follows). A tombstoned entry left indexed matches no key.
const probe = (es, eqExpr, onHit) => `(local.set $b (i32.and (local.get $h) (local.get $m)))
    (block $miss (loop $probe
      (local.set $w (i32.load ${bucketAt('(local.get $b)')}))
      (br_if $miss (i32.eqz (local.get $w)))
      (if (i32.eqz (i32.and (i32.xor (local.get $w) (local.get $h)) (i32.const ${TAG})))
        (then
          (local.set $slot ${entryOf('(local.get $w)', es)})
          (if (i32.eq (i32.load (local.get $slot)) (local.get $h))
            (then (if ${eqExpr} (then ${onHit}))))))
      (local.set $b (i32.and (i32.add (local.get $b) (i32.const 1)) (local.get $m)))
      (br $probe)))`

const probeLocals = '(local $off i32) (local $ent i32) (local $h i32) (local $ix i32) (local $m i32) (local $b i32) (local $w i32) (local $slot i32) (local $hi i32) (local $t i32)'

// The key's hash into $h. The speed tier computes `$__map_hash`'s value for
// the common keys in place, its arms as written there: a number's mix of its
// bits (either zero 2), a packed string's mix, a heap string's filled hash
// cell, a reference's (an object's, a collection's, a function's) mix of its
// bits; any other key (an atom, a BigInt, an array where arrays keep an
// identity, an unfilled cell) takes the call. The size tier calls it outright.
const BOX_HI = (LAYOUT.NAN_PREFIX << 16) | 0, PREFIX_HI = 0xFFF80000 | 0
const mixInto = `(local.set $h (i32.wrap_i64 (i64.xor (local.get $key) (i64.shr_u (local.get $key) (i64.const 32)))))
            (local.set $h (i32.mul (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 16))) (i32.const 0x85EBCA6B)))
            (local.set $h (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 13))))
            (if (i32.le_u (local.get $h) (i32.const 1)) (then (local.set $h (i32.add (local.get $h) (i32.const 2)))))`
// the tags `$__map_hash` mixes by their bits: every one but an atom, a string, a BigInt and an array keeping an identity
const bitsHashed = () => 0xFFFF & ~((1 << PTR.ATOM) | (1 << PTR.STRING) | (1 << PTR.BIGINT) | (arrayKeysOn() ? 1 << PTR.ARRAY : 0))
const keyHash = (hashFn) => hashFn !== '$__map_hash' || ctx.transform.optimize?.leanRuntime
  ? `(local.set $h (call ${hashFn} (local.get $key)))`
  : `(local.set $h (i32.const 0))
    (if (f64.eq (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $key)))
      (then
        (if (f64.eq (f64.reinterpret_i64 (local.get $key)) (f64.const 0))
          (then (local.set $h (i32.const 2)))
          (else ${mixInto})))
      (else
        (local.set $hi (i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const 32))))
        (if (i32.eq (i32.and (local.get $hi) (i32.const ${PREFIX_HI})) (i32.const ${BOX_HI}))
          (then
            (local.set $t (i32.and (i32.shr_u (local.get $hi) (i32.const ${LAYOUT.TAG_SHIFT - 32})) (i32.const ${LAYOUT.TAG_MASK})))
            (if (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
              (then
                (if (i32.and (local.get $hi) (i32.const ${LAYOUT.SSO_BIT}))
                  (then
                    (local.set $h (i32.mul
                      (i32.xor (i32.wrap_i64 (local.get $key)) (i32.mul (i32.xor (i32.and (local.get $hi) (i32.const 0x1FFF)) (i32.const 0x9E3779B9)) (i32.const 0x85EBCA6B)))
                      (i32.const 0xC2B2AE35)))
                    (local.set $h (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 15))))
                    (if (i32.le_u (local.get $h) (i32.const 1)) (then (local.set $h (i32.add (local.get $h) (i32.const 2))))))
                  (else (if (i32.eq (i32.and (local.get $hi) (i32.const ${LAYOUT.SLICE_BIT | STR_HCACHE_BIT})) (i32.const ${STR_HCACHE_BIT}))
                    (then (local.set $h (i32.load (i32.sub (i32.wrap_i64 (local.get $key)) (i32.const 8)))))))))
              (else (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${bitsHashed()}))
                (then ${mixInto}))))))))
    (if (i32.eqz (local.get $h)) (then (local.set $h (call $__map_hash (local.get $key)))))`
const typeExpr = (recv) => `(i32.wrap_i64 (i64.and (i64.shr_u (local.get ${recv}) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))`

// A probe's operand forms (collection.js tableProbe). `recv: 'off'` takes a
// proven table's offset: no tag to test, nothing to unbox. `key` names what the
// key is proven to be. 'bits': no string, BigInt or array, so SameValueZero is
// equal bits but for two numeric NaNs (a zero probes as +0, the zero a store
// keeps), and the hash is `$__map_hash`'s number and reference arms: a
// reference or a number its bits' mix, a zero 2, a NaN or an atom 3. 'str': a
// string or an atom: a string's content hash and, against a stored string,
// equal bits or equal content; an atom hashes 3 and is equal by its bits. A
// table is the one every probe reads, so a probe's form is its own site's
// proof, whatever keys the other sites store.
const BOX_TAG_HI_FORM = (0xFFF80000 | (LAYOUT.TAG_MASK << (LAYOUT.TAG_SHIFT - 32))) | 0
const STR_BOX_HI = ((LAYOUT.NAN_PREFIX << 16) | (PTR.STRING << (LAYOUT.TAG_SHIFT - 32))) | 0
const TAG_HI = (LAYOUT.TAG_MASK << (LAYOUT.TAG_SHIFT - 32)) | 0
const isStrHi = (hi) => `(i32.eq (i32.and ${hi} (i32.const ${BOX_TAG_HI_FORM})) (i32.const ${STR_BOX_HI}))`
const formParams = (form) => `${form.recv === 'off' ? '(param $o i32)' : '(param $coll i64)'} (param $key i64)`
const formLocals = (form) => lean() && form.key === 'bits' || form.key === 'ref' ? '' : form.key === 'bits' ? ' (local $kw i64) (local $kn i32)' : form.key === 'str' ? ' (local $kw i64) (local $ks i32)' : ''
const formResolve = (form) => `(local.set $off ${form.recv === 'off' ? '(local.get $o)' : offOf('$coll')})`
// The size tier calls each form's pair once (`$__hash_bits`, `$__eq_bits`,
// `$__hash_str`, `$__eq_str` below), where the speed tier writes it out in each probe.
const lean = () => !!ctx.transform.optimize?.leanRuntime
const formHash = (form, hashFn) => form.key === 'bits' && lean() ? '(local.set $h (call $__hash_bits (local.get $key)))'
  : form.key === 'str' && lean() ? '(local.set $h (call $__hash_str (local.get $key)))'
  : form.key === 'bits' ? `(local.set $h (i32.const 3))
    (if (f64.eq (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $key)))
      (then (if (f64.eq (f64.reinterpret_i64 (local.get $key)) (f64.const 0))
        (then (local.set $key (i64.const 0)) (local.set $h (i32.const 2)))
        (else ${mixInto})))
      (else
        (local.set $hi (i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const 32))))
        (if (i32.and (i32.eq (i32.and (local.get $hi) (i32.const ${PREFIX_HI})) (i32.const ${BOX_HI})) (i32.ne (i32.and (local.get $hi) (i32.const ${TAG_HI})) (i32.const 0)))
          (then ${mixInto})
          (else (local.set $kn ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$key']]))})))))`
  // a reference (an object, a closure, a table, a typed array, a date) or an atom
  // (undefined, null, a boolean), never a number, string or array: a reference's
  // bits mixed, as `$__map_hash`'s reference arm hashes them; an atom (tag 0) 3, as there
  : form.key === 'ref' ? `${mixInto}
    (if (i32.eqz (i32.and (i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const 32))) (i32.const ${TAG_HI})))
      (then (local.set $h (i32.const 3))))`
  : form.key === 'str' ? `(local.set $h (i32.const 3))
    (if (local.tee $ks ${isStrHi('(i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const 32)))')})
      (then (local.set $h (call $__str_hash (local.get $key)))))`
  : keyHash(hashFn)
const formEq = (form, eqExpr) => form.key === 'bits' && lean() ? '(call $__eq_bits (i64.load offset=8 (local.get $slot)) (local.get $key))'
  : form.key === 'str' && lean() ? '(call $__eq_str (i64.load offset=8 (local.get $slot)) (local.get $key))'
  : form.key === 'bits'
  ? `(i32.or (i64.eq (local.tee $kw (i64.load offset=8 (local.get $slot))) (local.get $key))
              (i32.and (local.get $kn) ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$kw']]))}))`
  : form.key === 'ref' ? '(i64.eq (i64.load offset=8 (local.get $slot)) (local.get $key))'
  : form.key === 'str' ? `(if (result i32) (i64.eq (local.tee $kw (i64.load offset=8 (local.get $slot))) (local.get $key))
              (then (i32.const 1))
              (else (if (result i32) (i32.and (local.get $ks) ${isStrHi('(i32.wrap_i64 (i64.shr_u (local.get $kw) (i64.const 32)))')})
                (then (call $__str_eq (local.get $kw) (local.get $key)))
                (else (i32.const 0)))))`
  : eqExpr
/** The bits form's hash: `$__map_hash`'s number and reference arms (a program
 *  whose keys hold no reference, keyArmsOn, its number arm: any NaN pattern 3). */
export const genHashBits = () => `(func $__hash_bits (param $key i64) (result i32)
    (local $h i32) (local $hi i32)
    (if (f64.eq (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $key)))
      (then (if (f64.eq (f64.reinterpret_i64 (local.get $key)) (f64.const 0)) (then (return (i32.const 2)))))
      (else ${keyArmsOn()?.refs === false ? '(return (i32.const 3))' : `
        (local.set $hi (i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const 32))))
        (if (i32.eqz (i32.and (i32.eq (i32.and (local.get $hi) (i32.const ${PREFIX_HI})) (i32.const ${BOX_HI})) (i32.ne (i32.and (local.get $hi) (i32.const ${TAG_HI})) (i32.const 0))))
          (then (return (i32.const 3))))`}))
    ${mixInto}
    (local.get $h))`
/** The string form's hash: a string's, any atom 3. */
export const genHashStr = () => `(func $__hash_str (param $key i64) (result i32)
    (if (result i32) ${isStrHi('(i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const 32)))')}
      (then (call $__str_hash (local.get $key)))
      (else (i32.const 3))))`
/** The bits form's equality of a stored key and a probe: equal bits, equal numbers (either zero), or two numeric NaNs. */
export const genEqBits = () => `(func $__eq_bits (param $a i64) (param $key i64) (result i32)
    (i32.or (i32.or (i64.eq (local.get $a) (local.get $key)) (f64.eq (f64.reinterpret_i64 (local.get $a)) (f64.reinterpret_i64 (local.get $key))))
      (i32.and ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$a']]))} ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$key']]))})))`
/** The string form's equality of a stored key and a probe: equal bits, or two strings of equal content. */
export const genEqStr = () => `(func $__eq_str (param $a i64) (param $key i64) (result i32)
    (if (result i32) (i32.and ${isStrHi('(i32.wrap_i64 (i64.shr_u (local.get $a) (i64.const 32)))')} ${isStrHi('(i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const 32)))')})
      (then (call $__str_eq (local.get $a) (local.get $key)))
      (else (i64.eq (local.get $a) (local.get $key)))))`

// A fresh entry's hash word packs the insertion sequence above the hash: the
// walkers order nothing by it any more, but a cursor finds its place by it
// and a rebuild keeps it.
const countStore = `(i32.store (i32.sub (local.get $off) (i32.const 8)) (i32.add (i32.load (i32.sub (local.get $off) (i32.const 8))) (i32.const 1)))`
const usedStore = `(i32.store offset=${TABLE.USED} (local.get $off) (i32.add (local.get $used) (i32.const 1)))`
const seqStore = () => `(i64.store (local.get $slot)
          (i64.or (i64.extend_i32_u (local.get $h)) (i64.shl (i64.extend_i32_u (global.get $__seq)) (i64.const 32))))
        (global.set $__seq (i32.add (global.get $__seq) (i32.const 1)))`

/** Add/set: a found key's value is replaced; a missing one is appended, its
 *  bucket the empty one the probe ended at; a full table is rebuilt first.
 *  `slotOnly` returns the value's address, a miss inserting undefined (the
 *  fused read-modify-write, src/compile/slot-update.js). */
export function genOrdUpsert(name, es, hashFn, eqExpr, expectedType, hasVal, hasExt, { slotOnly = false, prologue = '', form = {} } = {}) {
  if (lean()) return leanUpsert(name, es, hashFn, expectedType, hasVal, hasExt, slotOnly, prologue, form)
  const off = form.recv === 'off'
  const valParam = hasVal && !slotOnly ? '(param $val i64) ' : ''
  const storeVal = slotOnly ? `\n        (i64.store offset=16 (local.get $slot) (i64.const ${UNDEF_NAN}))`
    : hasVal ? `\n        (i64.store offset=16 (local.get $slot) (local.get $val))` : ''
  // a found key writes a Map's value, or hands its slot out for one; a Set's writes nothing
  const onHit = hasVal && !slotOnly ? `${saveTable(es)}
          (i64.store offset=16 (local.get $slot) (local.get $val)) (br $done)`
    : slotOnly ? `${saveTable(es)} (br $done)` : '(br $done)'
  const miss = slotOnly ? '(i32.const 0)' : '(local.get $coll)'
  const t = typeExpr('$coll')
  const extBranch = hasVal
    ? '(then (call $__ext_set (local.get $coll) (local.get $key) (local.get $val)) drop)'
    : '(then (nop))'
  const typeGuard = hasExt
    ? `(if (i32.ne ${t} (i32.const ${expectedType})) (then (if (i32.eq ${t} (i32.const ${PTR.EXTERNAL})) ${extBranch}) (return ${miss})))`
    : `(if (i32.ne ${t} (i32.const ${expectedType})) (then (return ${miss})))`
  return `(func $${name} ${formParams(form)} ${valParam}${slotOnly ? '(result i32)' : off ? '' : '(result i64)'}
    ${probeLocals}${formLocals(form)} (local $used i32)
    ${off ? '' : typeGuard}
    ${formResolve(form)}${prologue}
    ${formHash(form, hashFn)}
    (block $done (loop $retry
    ${geometry}
    ${probe(es, formEq(form, eqExpr), onHit)}
    ${saveTable(es)}
    (local.set $used ${ordUsedWat('(local.get $off)')})
    (if (i32.lt_u (local.get $used) ${ordEntriesWat('(i32.add (local.get $m) (i32.const 1))')})
      (then
        (local.set $slot (i32.add (local.get $ent) (i32.mul (local.get $used) (i32.const ${es}))))
        ${seqStore()}
        ${keyStore}${storeVal}
        (i32.store ${bucketAt('(local.get $b)')}
          (i32.or (i32.and (local.get $h) (i32.const ${TAG})) (i32.add (local.get $used) (i32.const 1))))
        ${usedStore}
        ${countStore}
        (br $done)))
    ;; full: the live entries move to a new block, which the header names
    (call $__ord_grow (local.get $off) (i32.const ${es}))
    (br $retry)))
    ${slotOnly ? '(i32.add (local.get $slot) (i32.const 16))' : off ? '' : '(local.get $coll)'})`
}

// A Map's value that is an array grown since it was stored names the stub its
// growth left: the read hands out the live block's pointer (the same array to
// `===`, core.js __same_ref) and stores it back, so the program's next reads
// of it hop nowhere (`m.get(k).push(v)` keeps every list of a multimap a stub
// otherwise). A table the reset keeps (below `__heap_reset`) keeps its slot.
const BOX_TAG_HI = (0xFFF80000 | (LAYOUT.TAG_MASK << (LAYOUT.TAG_SHIFT - 32))) | 0
const ARRAY_BOX_HI = ((LAYOUT.NAN_PREFIX << 16) | (PTR.ARRAY << (LAYOUT.TAG_SHIFT - 32))) | 0
const healValue = () => `(local.set $v (i64.load offset=16 (local.get $slot)))
          (if (i32.eq (i32.and (i32.wrap_i64 (i64.shr_u (local.get $v) (i64.const 32))) (i32.const ${BOX_TAG_HI})) (i32.const ${ARRAY_BOX_HI}))
            (then
              (local.set $vo (i32.wrap_i64 (local.get $v)))
              (if (i32.and (i32.ge_u (local.get $vo) (i32.const 8)) (i32.eq (i32.load (i32.sub (local.get $vo) (i32.const 4))) (i32.const -1)))
                (then
                  (local.set $v (i64.or (i64.and (local.get $v) (i64.const 0xFFFFFFFF00000000)) (i64.extend_i32_u (call $__ptr_offset_fwd (local.get $vo)))))
                  ${hasDurableReset() ? `(if (i32.ge_u (local.get $slot) ${heapResetWat()}) (then (i64.store offset=16 (local.get $slot) (local.get $v))))` : '(i64.store offset=16 (local.get $slot) (local.get $v))'}))))
          (return (local.get $v))`

/** The value of the entry at `slot`, healed as a Map read heals it (a statement's
 *  fused read, compile/emit/fuse-probes.js). */
export const genSlotHeal = () => `(func $__slot_heal (param $slot i32) (result i64)
    (local $v i64) (local $vo i32)
    ${healValue()})`

/** get/has: the value (or `missing`), or 1/0. hashFn null takes the hash as a parameter. */
export function genOrdLookup(name, es, hashFn, eqExpr, expectedType, wantValue = true, hasExt = false, missing = UNDEF_NAN, form = {}) {
  if (lean() && hashFn) return leanLookup(name, es, hashFn, expectedType, wantValue, hasExt, missing, form)
  const rt = wantValue ? 'i64' : 'i32'
  const absent = wantValue ? `(i64.const ${missing})` : '(i32.const 0)'
  const onHit = wantValue ? '(br $hit)' : '(return (i32.const 1))'
  const t = typeExpr('$coll')
  const typeGuard = hasExt
    ? `(if (i32.ne ${t} (i32.const ${expectedType})) (then (if (i32.eq ${t} (i32.const ${PTR.EXTERNAL}))
        (then (return ${wantValue
          ? '(call $__ext_get (local.get $coll) (local.get $key))'
          : '(call $__ext_has (local.get $coll) (local.get $key))'}))
        (else (return ${absent})))))`
    : `(if (i32.ne ${t} (i32.const ${expectedType})) (then (return ${absent})))`
  return `(func $${name} ${formParams(form)} ${hashFn || form.key ? '' : '(param $hk i32)'} (result ${rt})
    ${probeLocals}${formLocals(form)}${wantValue ? ' (local $v i64) (local $vo i32)' : ''}
    ${form.recv === 'off' ? '' : typeGuard}
    ${formResolve(form)}
    ${hashFn || form.key ? formHash(form, hashFn) : '(local.set $h (local.get $hk))'}
    ${geometry}
    ${wantValue ? `(block $hit
      ${probe(es, formEq(form, eqExpr), onHit)}
      (return ${absent}))
    ${healValue()}` : `${probe(es, formEq(form, eqExpr), onHit)}
    ${absent}`})`
}

/** A statement's probe that may store (compile/emit/fuse-probes.js): the key's
 *  entry address, or 0 with the empty bucket the probe ended at and the key's
 *  hash left in `$__find_b`/`$__find_h` for `__ord_put_at`, which inserts there
 *  with no second probe. The receiver is a present table of `expectedType`;
 *  `form` its operands' forms where the summary proves them, as the methods'
 *  probes take them (formParams): the table's offset, the key's hash and
 *  equality by its kind. */
export function genOrdFind(name, es, hashFn, eqExpr, prologue = '', form = null) {
  return `(func $${name} ${form ? formParams(form) : '(param $coll i64) (param $key i64)'} (result i32)
    ${probeLocals}${form ? formLocals(form) : ''}
    ${formResolve(form ?? {})}${prologue}
    ${saveTable(es)}
    ${form ? formHash(form, hashFn) : keyHash(hashFn)}
    ${geometry}
    ${probe(es, form ? formEq(form, eqExpr) : eqExpr, '(return (local.get $slot))')}
    (global.set $__find_b (local.get $b))
    (global.set $__find_h (local.get $h))
    (i32.const 0))`
}

/** The insertion a find that missed leaves for its statement: the entry
 *  appended, bucket `b` (empty since: nothing ran between) pointing at it; a
 *  full table takes the ordinary insertion, which grows it, of the find's forms
 *  (`form`, the table's offset and the key's form, as genOrdFind took them). */
export function genOrdPutAt(name, es, hasVal, fallback, form = null) {
  return `(func $${name} ${form ? formParams(form) : '(param $coll i64) (param $key i64)'} ${hasVal ? '(param $val i64) ' : ''}(param $b i32) (param $h i32)
    (local $off i32) (local $used i32) (local $slot i32)
    ${formResolve(form ?? {})}
    (local.set $used ${ordUsedWat('(local.get $off)')})
    (if (i32.ge_u (local.get $used) ${ordEntriesWat(ordCapWat('(local.get $off)'))})
      (then ${form ? '' : '(drop '}(call $${fallback} (local.get $${form ? 'o' : 'coll'}) (local.get $key)${hasVal ? ' (local.get $val)' : ''})${form ? '' : ')'} (return)))
    (local.set $slot (i32.add ${ordFirstWat('(local.get $off)')} (i32.mul (local.get $used) (i32.const ${es}))))
    ${seqStore()}
    ${keyStoreOf(form)}${hasVal ? `
    (i64.store offset=16 (local.get $slot) (local.get $val))` : ''}
    (i32.store (i32.add ${ordIndexWat('(local.get $off)')} (i32.shl (local.get $b) (i32.const 2)))
      (i32.or (i32.and (local.get $h) (i32.const ${TAG})) (i32.add (local.get $used) (i32.const 1))))
    ${usedStore}
    ${countStore})`
}

// A found entry's removal: its key the tombstone, its bucket left pointing at
// it (a tombstone matches no key, and a probe passes it as it passes any
// other key's entry; the buckets filled never outnumber the entries appended,
// which a rebuild clears of tombstones), the table's size one less.
const deleteTail = (es) => `${saveTable(es)}
    (i64.store offset=8 (local.get $slot) (i64.const ${TOMB_NAN}))
    (i32.store (i32.sub (local.get $off) (i32.const 8))
      (i32.sub (i32.load (i32.sub (local.get $off) (i32.const 8))) (i32.const 1)))
    (i32.const 1)`
/** delete: the entry tombstoned in place, its bucket's gap closed by backward
 *  shift (a bucket stays where its home lies cyclically in the gap's (b, j]);
 *  1 when the key was there. */
export function genOrdDelete(name, es, hashFn, eqExpr, expectedType, form = {}) {
  if (lean()) return leanDelete(name, es, hashFn, expectedType, form)
  // (the speed tier closes the bucket's gap by backward shift: a probe past a
  // churned table's deletes ends where its live keys do)
  return `(func $${name} ${formParams(form)} (result i32)
    ${probeLocals}${formLocals(form)} (local $j i32) (local $k i32)
    ${form.recv === 'off' ? '' : `(if (i32.ne ${typeExpr('$coll')} (i32.const ${expectedType})) (then (return (i32.const 0))))`}
    ${formResolve(form)}
    ${formHash(form, hashFn)}
    ${geometry}
    (block $found
      ${probe(es, formEq(form, eqExpr), '(br $found)')}
      (return (i32.const 0)))
    ${saveTable(es)}
    (i64.store offset=8 (local.get $slot) (i64.const ${TOMB_NAN}))
    (local.set $j (local.get $b))
    (block $stop (loop $shift
      (local.set $j (i32.and (i32.add (local.get $j) (i32.const 1)) (local.get $m)))
      (local.set $w (i32.load ${bucketAt('(local.get $j)')}))
      (br_if $stop (i32.eqz (local.get $w)))
      (local.set $k (i32.and (i32.load ${entryOf('(local.get $w)', es)}) (local.get $m)))
      (if (i32.le_u (local.get $b) (local.get $j))
        (then (br_if $shift (i32.and (i32.lt_u (local.get $b) (local.get $k)) (i32.le_u (local.get $k) (local.get $j)))))
        (else (br_if $shift (i32.or (i32.lt_u (local.get $b) (local.get $k)) (i32.le_u (local.get $k) (local.get $j))))))
      (i32.store ${bucketAt('(local.get $b)')} (local.get $w))
      (local.set $b (local.get $j))
      (br $shift)))
    (i32.store ${bucketAt('(local.get $b)')} (i32.const 0))
    (i32.store (i32.sub (local.get $off) (i32.const 8))
      (i32.sub (i32.load (i32.sub (local.get $off) (i32.const 8))) (i32.const 1)))
    (i32.const 1))`
}

// The size tier writes a table's probe once (`$__ord_probe`, a form's own
// beside it: `_b`, `_s`), its insertion once (`$__ord_insert`); every operation calls them, where the speed tier writes
// each out in place. The probe leaves the bucket it ended at in `$__find_b`,
// the key's own or the empty one an insertion fills.
const probeOf = (form) => form.key === 'bits' ? '$__ord_probe_b' : form.key === 'str' ? '$__ord_probe_s' : '$__ord_probe'
const probeCall = (form, es) => `(call ${probeOf(form)} (local.get $off) (local.get $key) (local.get $h) (i32.const ${es}))`
const leanLocals = '(local $off i32) (local $h i32) (local $slot i32) (local $hi i32) (local $t i32)'

/** The probe of the size tier: the entry of `$key` (hash `$h`) in the table at
 *  `$off` of `$es`-byte entries, or 0. `eqExpr` decides a
 *  stored key (at `$slot`) against `$key`. */
export const genOrdProbe = (name, eqExpr) => `(func $${name} (param $off i32) (param $key i64) (param $h i32) (param $es i32) (result i32)
    (local $ix i32) (local $m i32) (local $b i32) (local $w i32) (local $slot i32)
    (local.set $ix ${ordIndexWat('(local.get $off)')})
    (local.set $m (i32.sub ${ordCapWat('(local.get $off)')} (i32.const 1)))
    (local.set $b (i32.and (local.get $h) (local.get $m)))
    (block $miss (loop $probe
      (local.set $w (i32.load ${bucketAt('(local.get $b)')}))
      (br_if $miss (i32.eqz (local.get $w)))
      (if (i32.eqz (i32.and (i32.xor (local.get $w) (local.get $h)) (i32.const ${TAG})))
        (then
          (local.set $slot (i32.add ${ordFirstWat('(local.get $off)')} (i32.mul (i32.sub (i32.and (local.get $w) (i32.const ${IDX})) (i32.const 1)) (local.get $es))))
          (if (i32.eq (i32.load (local.get $slot)) (local.get $h))
            (then (if ${eqExpr} (then (global.set $__find_b (local.get $b)) (return (local.get $slot))))))))
      (local.set $b (i32.and (i32.add (local.get $b) (i32.const 1)) (local.get $m)))
      (br $probe)))
    (global.set $__find_b (local.get $b))
    (i32.const 0))`
/** The forms' probes: equality by bits, by a string's content. */
export const genOrdProbeForm = (key) => genOrdProbe(key === 'bits' ? '__ord_probe_b' : '__ord_probe_s', formEq({ key }))

/** An entry appended for hash `$h` at the bucket the probe left in `$__find_b`:
 *  its address, the key and the value for the caller to store; 0 when the
 *  table is full. */
export const genOrdInsert = () => `(func $__ord_insert (param $off i32) (param $h i32) (param $es i32) (result i32)
    (local $used i32) (local $slot i32)
    (local.set $used ${ordUsedWat('(local.get $off)')})
    (if (i32.ge_u (local.get $used) ${ordEntriesWat(ordCapWat('(local.get $off)'))}) (then (return (i32.const 0))))
    (local.set $slot (i32.add ${ordFirstWat('(local.get $off)')} (i32.mul (local.get $used) (local.get $es))))
    ${seqStore()}
    (i32.store (i32.add ${ordIndexWat('(local.get $off)')} (i32.shl (global.get $__find_b) (i32.const 2)))
      (i32.or (i32.and (local.get $h) (i32.const ${TAG})) (i32.add (local.get $used) (i32.const 1))))
    ${usedStore}
    ${countStore}
    (local.get $slot))`

const leanTypeGuard = (expectedType, miss, extThen) => {
  const t = typeExpr('$coll')
  return extThen
    ? `(if (i32.ne ${t} (i32.const ${expectedType})) (then (if (i32.eq ${t} (i32.const ${PTR.EXTERNAL})) ${extThen}) (return ${miss})))`
    : `(if (i32.ne ${t} (i32.const ${expectedType})) (then (return ${miss})))`
}

function leanUpsert(name, es, hashFn, expectedType, hasVal, hasExt, slotOnly, prologue, form) {
  const off = form.recv === 'off'
  const valParam = hasVal && !slotOnly ? '(param $val i64) ' : ''
  const storeVal = slotOnly ? `(i64.store offset=16 (local.get $slot) (i64.const ${UNDEF_NAN}))`
    : hasVal ? `(i64.store offset=16 (local.get $slot) (local.get $val))` : ''
  const onHit = hasVal && !slotOnly ? `${saveTable(es)} (i64.store offset=16 (local.get $slot) (local.get $val)) (br $done)`
    : slotOnly ? `${saveTable(es)} (br $done)` : '(br $done)'
  const guard = off ? '' : leanTypeGuard(expectedType, slotOnly ? '(i32.const 0)' : '(local.get $coll)',
    !hasExt ? null : hasVal ? '(then (call $__ext_set (local.get $coll) (local.get $key) (local.get $val)) drop)' : '(then (nop))')
  return `(func $${name} ${formParams(form)} ${valParam}${slotOnly ? '(result i32)' : off ? '' : '(result i64)'}
    ${leanLocals}${formLocals(form)}
    ${guard}
    ${formResolve(form)}${prologue}
    ${formHash(form, hashFn)}
    (block $done (loop $retry
      (if (local.tee $slot ${probeCall(form, es)}) (then ${onHit}))
      ${saveTable(es)}
      (if (local.tee $slot (call $__ord_insert (local.get $off) (local.get $h) (i32.const ${es})))
        (then
          ${keyStoreOf(form)}
          ${storeVal}
          (br $done)))
      (call $__ord_grow (local.get $off) (i32.const ${es}))
      (br $retry)))
    ${slotOnly ? '(i32.add (local.get $slot) (i32.const 16))' : off ? '' : '(local.get $coll)'})`
}

// (a value that is an array grown since it was stored keeps the stub it names:
// the speed tier's read heals it, a hop the size tier spends for the bytes)
function leanLookup(name, es, hashFn, expectedType, wantValue, hasExt, missing, form) {
  const absent = wantValue ? `(i64.const ${missing})` : '(i32.const 0)'
  const guard = form.recv === 'off' ? '' : leanTypeGuard(expectedType, absent, !hasExt ? null : `(then (return ${wantValue
    ? '(call $__ext_get (local.get $coll) (local.get $key))'
    : '(call $__ext_has (local.get $coll) (local.get $key))'}))`)
  return `(func $${name} ${formParams(form)} (result ${wantValue ? 'i64' : 'i32'})
    ${leanLocals}${formLocals(form)}
    ${guard}
    ${formResolve(form)}
    ${formHash(form, hashFn)}
    ${wantValue ? `(if (i32.eqz (local.tee $slot ${probeCall(form, es)})) (then (return ${absent})))
    (i64.load offset=16 (local.get $slot))` : `(i32.ne ${probeCall(form, es)} (i32.const 0))`})`
}

function leanDelete(name, es, hashFn, expectedType, form) {
  return `(func $${name} ${formParams(form)} (result i32)
    ${leanLocals}${formLocals(form)}
    ${form.recv === 'off' ? '' : `(if (i32.ne ${typeExpr('$coll')} (i32.const ${expectedType})) (then (return (i32.const 0))))`}
    ${formResolve(form)}
    ${formHash(form, hashFn)}
    (if (i32.eqz (local.tee $slot ${probeCall(form, es)})) (then (return (i32.const 0))))
    ${deleteTail(es)})`
}

/** A new empty table of `cap` buckets and `es`-byte entries: its header's address, its
 *  first block behind it. */
export const genOrdNew = () => `(func $__ord_new (param $cap i32) (param $es i32) (result i32)
    (local $at i32) (local $ix i32)
    (local.set $at (call $__alloc (i32.add (i32.const ${16 + TABLE.BYTES}) ${ordBytesWat('(local.get $cap)', '(local.get $es)')})))
    (i64.store (local.get $at) (i64.const 0))
    (i32.store offset=8 (local.get $at) (i32.const 0))
    (i32.store offset=12 (local.get $at) (local.get $cap))
    (i64.store offset=${16 + TABLE.ENTRIES} (local.get $at) (i64.extend_i32_u (i32.add (local.get $at) (i32.const ${16 + TABLE.BYTES}))))
    (i64.store offset=${16 + TABLE.INDEX} (local.get $at) (i64.extend_i32_u (local.tee $ix
      (i32.add (i32.add (local.get $at) (i32.const ${16 + TABLE.BYTES})) (i32.mul ${ordEntriesWat('(local.get $cap)')} (local.get $es))))))
    (memory.fill (local.get $ix) (i32.const 0) (i32.shl (local.get $cap) (i32.const 2)))
    (i32.add (local.get $at) (i32.const 16)))`

/** The `n` entries at `src` laid past their tombstones, in their order, into the block at `to` of
 *  `cap` buckets (it holds them: the callers size it), each given its bucket by its stored hash,
 *  and the header at `off` naming it. The block may be the one they stand in: an entry never
 *  moves up, and the buckets lie past the last of them. */
export const genOrdLay = () => `(func $__ord_lay (param $off i32) (param $src i32) (param $n i32) (param $to i32) (param $cap i32) (param $es i32)
    (local $ix i32) (local $m i32) (local $end i32) (local $j i32) (local $h i32) (local $b i32) (local $w i64) (local $key i64)
    (local.set $end (i32.add (local.get $src) (i32.mul (local.get $n) (local.get $es))))
    (local.set $ix (i32.add (local.get $to) (i32.mul ${ordEntriesWat('(local.get $cap)')} (local.get $es))))
    (local.set $m (i32.sub (local.get $cap) (i32.const 1)))
    (memory.fill (local.get $ix) (i32.const 0) (i32.shl (local.get $cap) (i32.const 2)))
    (i32.store (local.get $off) (local.get $to))
    (i32.store offset=${TABLE.INDEX} (local.get $off) (local.get $ix))
    (block $done (loop $each
      (br_if $done (i32.ge_u (local.get $src) (local.get $end)))
      (local.set $key (i64.load offset=8 (local.get $src)))
      (if (i64.ne (local.get $key) (i64.const ${TOMB_NAN}))
        (then
          (local.set $w (i64.load (local.get $src)))
          (i64.store (local.get $to) (local.get $w))
          (i64.store offset=8 (local.get $to) (local.get $key))
          (if (i32.ne (local.get $es) (i32.const 16)) (then (i64.store offset=16 (local.get $to) (i64.load offset=16 (local.get $src)))))
          (local.set $to (i32.add (local.get $to) (local.get $es)))
          (local.set $j (i32.add (local.get $j) (i32.const 1)))
          (local.set $h (i32.wrap_i64 (local.get $w)))
          (local.set $b (i32.and (local.get $h) (local.get $m)))
          (block $placed (loop $probe
            (br_if $placed (i32.eqz (i32.load ${bucketAt('(local.get $b)')})))
            (local.set $b (i32.and (i32.add (local.get $b) (i32.const 1)) (local.get $m)))
            (br $probe)))
          (i32.store ${bucketAt('(local.get $b)')} (i32.or (i32.and (local.get $h) (i32.const ${TAG})) (local.get $j)))))
      (local.set $src (i32.add (local.get $src) (local.get $es)))
      (br $each)))
    (i32.store offset=${TABLE.USED} (local.get $off) (local.get $j))
    (i32.store (i32.sub (local.get $off) (i32.const 8)) (local.get $j))
    (i32.store (i32.sub (local.get $off) (i32.const 4)) (local.get $cap)))`

/** The cold growth of a full table: twice the buckets (four times past
 *  GROW_QUAD_CAP), or as many when at least half the usable entries are
 *  tombstones. A block that ends at the heap top above the reset mark grows
 *  where it stands (as an array's storage does, module/array.js), the heap top
 *  moved to its new end, and so does one that keeps its buckets; any other
 *  table takes a new block. */
export const genOrdGrow = () => {
  const inPlace = !ctx.memory.shared && (ctx.transform.alloc !== false || !ctx.transform.optimize?.leanRuntime)
  return `(func $__ord_grow (param $off i32) (param $es i32)
    (local $cap i32) (local $ent i32) (local $used i32) (local $newcap i32) (local $to i32)${inPlace ? ' (local $next i32)' : ''}
    (local.set $cap ${ordCapWat('(local.get $off)')})
    (local.set $ent ${ordFirstWat('(local.get $off)')})
    (local.set $used ${ordUsedWat('(local.get $off)')})
    (local.set $newcap (select (local.get $cap)
      (i32.shl (local.get $cap) (select (i32.const 2) (i32.const 1) (i32.ge_u (local.get $cap) (i32.const ${GROW_QUAD_CAP}))))
      (i32.lt_u (i32.shl (i32.load (i32.sub (local.get $off) (i32.const 8))) (i32.const 1)) (local.get $used))))
    (call $__table_check (local.get $newcap))${inPlace ? `
    (local.set $next (i32.add (local.get $ent) ${ordBytesWat('(local.get $newcap)', '(local.get $es)')}))
    (if (i32.and
          (i32.and (i32.ge_u (local.get $ent) ${heapResetWat()}) (i32.ge_u (local.get $next) (local.get $ent)))
          (i32.or (i32.eq (local.get $newcap) (local.get $cap))
            (i32.eq (i32.add (local.get $ent) ${ordBytesWat('(local.get $cap)', '(local.get $es)')}) (global.get $__heap))))
      (then
        (if (i32.gt_u (local.get $next) (global.get $__heap))
          (then
            (if (i32.gt_u (local.get $next) (global.get $__heap_end)) (then (call $__memgrow (local.get $next))))
            (global.set $__heap (local.get $next))))
        (local.set $to (local.get $ent)))
      (else (local.set $to (call $__alloc ${ordBytesWat('(local.get $newcap)', '(local.get $es)')}))))` : `
    (local.set $to (call $__alloc ${ordBytesWat('(local.get $newcap)', '(local.get $es)')}))`}
    (call $__ord_lay (local.get $off) (local.get $ent) (local.get $used) (local.get $to) (local.get $newcap) (local.get $es)))`
}

/** A cursor's step (module/collection.js cursorStep, written out): the next
 *  live entry of the table `$coll` names, walking from index `$i` past the entry
 *  of sequence `$s`, in `$es`-byte entries: its address, the index after it in
 *  `$__coll_i`; 0 past the last. A growth or a clear the walk met seeks. */
export const genCollStep = () => `(func $__coll_step (param $coll i64) (param $i i32) (param $s i32) (param $es i32) (result i32)
    (local $ent i32) (local $used i32) (local $slot i32)
    (local.set $ent ${ordFirstWat(offOf('$coll'))})
    (local.set $used ${ordUsedWat(offOf('$coll'))})
    (if (i32.and (i32.ne (local.get $i) (i32.const 0))
          (i32.or (i32.gt_u (local.get $i) (local.get $used))
            (i32.ne (i32.load offset=4 (i32.add (local.get $ent) (i32.mul (i32.sub (local.get $i) (i32.const 1)) (local.get $es)))) (local.get $s))))
      (then (local.set $i (call $__coll_seek (local.get $ent) (local.get $used) (local.get $es) (local.get $s)))))
    (loop $skip
      (if (i32.ge_u (local.get $i) (local.get $used)) (then (return (i32.const 0))))
      (local.set $slot (i32.add (local.get $ent) (i32.mul (local.get $i) (local.get $es))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $skip (i64.eq (i64.load offset=8 (local.get $slot)) (i64.const ${TOMB_NAN}))))
    (global.set $__coll_i (local.get $i))
    (local.get $slot))`

/** A copy of the table at `off` (`new Set(set)`, `new Map(map)`), sized for
 *  `want` buckets: the block whole where it holds no more (its entries keep
 *  their order and their sequences, its buckets their places), else the live
 *  entries laid into `want`. The table's own properties stay its own. */
export const genOrdCopy = () => `(func $__ord_copy (param $off i32) (param $es i32) (param $want i32) (result i32)
    (local $cap i32) (local $dst i32)
    (local.set $cap ${ordCapWat('(local.get $off)')})
    (if (i32.gt_u (local.get $cap) (local.get $want))
      (then
        (local.set $dst (call $__ord_new (local.get $want) (local.get $es)))
        (call $__ord_lay (local.get $dst) ${ordFirstWat('(local.get $off)')} ${ordUsedWat('(local.get $off)')} ${ordFirstWat('(local.get $dst)')} (local.get $want) (local.get $es))
        (return (local.get $dst))))
    (local.set $dst (call $__ord_new (local.get $cap) (local.get $es)))
    (i32.store (i32.sub (local.get $dst) (i32.const 8)) (i32.load (i32.sub (local.get $off) (i32.const 8))))
    (i32.store offset=${TABLE.USED} (local.get $dst) ${ordUsedWat('(local.get $off)')})
    (memory.copy ${ordFirstWat('(local.get $dst)')} ${ordFirstWat('(local.get $off)')} ${ordBytesWat('(local.get $cap)', '(local.get $es)')})
    (local.get $dst))`
