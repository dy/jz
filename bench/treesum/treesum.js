// treesum.js – one complete binary tree of 2^20 - 1 class instances, each holding a
// number and two children or null, summed by recursion two ways: a free function that
// recurses into null and tests it there (`sum`), and a method that tests each child for
// null before it calls (`TreeNode.sum`). nish's bench/treesum.ts
// (https://github.com/amritk/nish, MIT), the program its own measurements of a
// self-recursive checked sum use, written as JavaScript: the same tree built in the same
// order, the same walks and the same fold of each pass's sum.
//
// The tree is built once, before the warm-up; a run is PASSES walks of each kind where
// nish's program makes 60 of each in one process. Each pass first sets the root's value
// to the pass number, so no pass repeats the one before it; a node's value is its heap
// number masked to ten bits, so every sum stays an int32.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over the fold of every pass of every
// run, the fold nish's program prints: h rotated left five bits, the sum xored in.

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const DEPTH = 20
const PASSES = 4
const N_RUNS = 21
const N_WARMUP = 5

class TreeNode {
  constructor(value, left, right) {
    this.value = value
    this.left = left
    this.right = right
  }

  sum() {
    const left = this.left
    const right = this.right
    const l = left === null ? 0 : left.sum()
    if (right === null) return this.value + l
    return this.value + l + right.sum()
  }
}

const sum = (t) => {
  if (t === null) return 0
  return t.value + sum(t.left) + sum(t.right)
}

// A complete tree of `depth` levels; node `id`'s children are `2 * id` and `2 * id + 1`.
const build = (depth, id) => {
  const left = depth > 1 ? build(depth - 1, id * 2) : null
  const right = depth > 1 ? build(depth - 1, id * 2 + 1) : null
  return new TreeNode(id & 1023, left, right)
}

const walk = (root) => {
  let fn = 0, method = 0
  for (let pass = 0; pass < PASSES; pass++) {
    root.value = pass
    fn = ((fn << 5) | (fn >>> 27)) ^ sum(root)
  }
  for (let pass = 0; pass < PASSES; pass++) {
    root.value = pass
    method = ((method << 5) | (method >>> 27)) ^ root.sum()
  }
  return mix(fn, method)
}

export let main = () => {
  const root = build(DEPTH, 1)
  for (let i = 0; i < N_WARMUP; i++) walk(root)

  let h = 0x811c9dc5 | 0
  const samples = new Float64Array(N_RUNS)
  for (let i = 0; i < N_RUNS; i++) {
    const t0 = performance.now()
    h = mix(h, walk(root))
    samples[i] = performance.now() - t0
  }
  printResult(medianUs(samples), h >>> 0, (1 << DEPTH) - 1, 2 * PASSES, N_RUNS)
}
