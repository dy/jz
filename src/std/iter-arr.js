/**
 * `jz:iter-arr` – `Array.from` over iterator-minting programs: protocol
 * values materialize, arrays COPY (from() always returns a fresh array),
 * array-likes build by length.
 *
 * @module std/iter-arr
 */

export default `
export let __it_arr = (v) => {
  if (v == null) throw new TypeError('value is not iterable')
  // Native collection methods expose snapshot views (README.md), as __it_open.
  if (v instanceof Map) v = v.entries()
  else if (v instanceof Set) v = v.values()
  let w = v
  if (typeof w === 'object' && w[Symbol.iterator] != null) w = w[Symbol.iterator]()
  if (typeof w === 'object' && w.next != null) {
    let a = [], r = w.next()
    while (!r.done) { a.push(r.value); r = w.next() }
    return a
  }
  let a = [], n = v.length
  for (let i = 0; i < n; i++) {
    if (typeof v === 'string') { let cp = v.codePointAt(i); a.push(String.fromCodePoint(cp)); if (cp > 65535) i++ }
    else a.push(v[i])
  }
  return a
}
`
