// treesum.nish.ts: nish port of treesum.js, the tree, its two walks and the fold as nish's
// own bench/treesum.ts writes them.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const DEPTH: i32 = 20
const PASSES: i32 = 4
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class TreeNode {
  value: i32
  left: TreeNode | null
  right: TreeNode | null
  constructor(value: i32, left: TreeNode | null, right: TreeNode | null) {
    this.value = value
    this.left = left
    this.right = right
  }

  sum(): i32 {
    const left = this.left
    const right = this.right
    const l = left === null ? 0 : left.sum()
    if (right === null) {
      return this.value + l
    }
    return this.value + l + right.sum()
  }
}

const sum = (t: TreeNode | null): i32 => {
  if (t === null) {
    return 0
  }
  return t.value + sum(t.left) + sum(t.right)
}

/** A complete tree of `depth` levels; node `id`'s children are `2 * id` and `2 * id + 1`. */
const build = (depth: i32, id: i32): TreeNode => {
  const left: TreeNode | null = depth > 1 ? build(depth - 1, id * 2) : null
  const right: TreeNode | null = depth > 1 ? build(depth - 1, id * 2 + 1) : null
  return new TreeNode(id & 1023, left, right)
}

const walk = (root: TreeNode): u32 => {
  let fn: i32 = 0
  let method: i32 = 0
  for (let pass = 0; pass < PASSES; pass++) {
    root.value = pass
    fn = ((fn << 5) | (fn >>> 27)) ^ sum(root)
  }
  for (let pass = 0; pass < PASSES; pass++) {
    root.value = pass
    method = ((method << 5) | (method >>> 27)) ^ root.sum()
  }
  return mix(toU32(fn), toU32(method))
}

export const main = (): i32 => {
  const root = build(DEPTH, 1)
  for (let i = 0; i < N_WARMUP; i++) {
    walk(root)
  }

  let h: u32 = 2166136261
  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    h = mix(h, walk(root))
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), h, toI64((1 << DEPTH) - 1), 2 * PASSES, N_RUNS)
  return 0
}
