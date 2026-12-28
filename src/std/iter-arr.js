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
  // The value's own iterator, then a collection's snapshot view (README.md), as __it_open.
  if ((typeof v === 'object' || typeof v === 'function') && v[Symbol.iterator] != null) v = v[Symbol.iterator]()
  else if (v instanceof Map) v = v.entries()
  else if (v instanceof Set) v = v.values()
  if (typeof v === 'object' && v.next != null) {
    let a = [], r = v.next()
    while (!r.done) { a.push(r.value); r = v.next() }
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
