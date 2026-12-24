/**
 * The bytes a module wrote, by 64 KiB page: a bump allocator's heap never frees below its
 * high-water mark, a page released by a rewind holds what was written there, and one never
 * written reads zero. The memory's own size says less: it grows by doubling, and a compile's
 * reserves address space it never touches.
 */
export const touched = (memory) => {
  const words = new BigUint64Array(memory.buffer), page = 8192
  let pages = 0
  for (let p = 0; p < words.length; p += page) {
    const end = Math.min(p + page, words.length)
    for (let i = p; i < end; i++) if (words[i] !== 0n) { pages++; break }
  }
  return pages * 65536
}
