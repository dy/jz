/**
 * `jz:bigint` – what an operator over BigInts does that no one instruction of i64 does.
 *
 * @module std/bigint
 */

export default `
/** \`base ** exponent\` (ECMA-262 6.1.6.2.3 BigInt::exponentiate), as wide as the program's BigInts are. */
export let __big_pow = (base, exponent) => {
  if (typeof base !== 'bigint' || typeof exponent !== 'bigint') throw new TypeError('Cannot mix BigInt and other types, use explicit conversions')
  if (exponent < 0n) throw new RangeError('Exponent must be non-negative')
  let out = 1n, b = base, e = exponent
  while (e > 0n) {
    if ((e & 1n) === 1n) out = out * b
    e = e >> 1n
    if (e > 0n) b = b * b
  }
  return out
}
`
