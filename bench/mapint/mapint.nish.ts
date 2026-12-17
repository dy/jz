// mapint.nish.ts: nish port of mapint.js (same edges, searches and checksum):
// graph analytics over sparse integer ids with nish's Map. The result object is a
// class; the queue JS empties with `queue.length = 0` is a fresh array per search
// (a nish array's length is read-only).

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const NODES: i32 = 1 << 12
const EDGES: i32 = 3 * NODES
const SOURCES: i32 = 4
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class Analysis {
  nodes: i32
  degrees: Map<i32, i32>
  searches: i32[]

  constructor(nodes: i32, degrees: Map<i32, i32>, searches: i32[]) {
    this.nodes = nodes
    this.degrees = degrees
    this.searches = searches
  }
}

// a node number to its id: a bijective scramble of 30 bits
const idOf = (n: i32): i32 => {
  let x: u32 = (toU32(n + 1) * 0x2c1b3c6d) & 0x3fffffff
  x ^= x >>> 15
  return toI32((x * 0x297a2d39) & 0x3fffffff)
}

const buildEdges = (src: i32[], dst: i32[]): void => {
  let s: u32 = 0x2545f491
  for (let i = 0; i < src.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    const a = toI32((s >>> 2) & toU32(NODES - 1))
    const b = (s & 1) === 0 ? toI32((s >>> 16) & 1023) : toI32((s >>> 16) & toU32(NODES - 1))
    src[i] = idOf(a)
    dst[i] = idOf(b === a ? (a + 1) & (NODES - 1) : b)
  }
}

const analyze = (src: i32[], dst: i32[]): Analysis => {
  const adj = new Map<i32, i32[]>()
  for (let i = 0; i < src.length; i++) {
    const a = src[i]
    const b = dst[i]
    const la = adj.get(a)
    if (la === undefined) {
      const fresh: i32[] = []
      adj.set(a, fresh)
      fresh.push(b)
    } else {
      la.push(b)
    }
    const lb = adj.get(b)
    if (lb === undefined) {
      const fresh: i32[] = []
      adj.set(b, fresh)
      fresh.push(a)
    } else {
      lb.push(a)
    }
  }
  const degrees = new Map<i32, i32>()
  for (const list of adj.values()) {
    const n = list.length
    degrees.set(n, (degrees.get(n) ?? 0) + 1)
  }
  const searches: i32[] = []
  for (let k = 0; k < SOURCES; k++) {
    const ri = (k * 6151) % src.length
    const root = src[ri]
    const dist = new Map<i32, i32>()
    dist.set(root, 0)
    const queue: i32[] = []
    queue.push(root)
    let sum = 0
    for (let head = 0; head < queue.length; head++) {
      const v = queue[head]
      const d = (dist.get(v) ?? 0) + 1
      const list = adj.get(v)
      if (list !== undefined) {
        for (let j = 0; j < list.length; j++) {
          const w = list[j]
          if (!dist.has(w)) {
            dist.set(w, d)
            sum += d
            queue.push(w)
          }
        }
      }
    }
    searches.push(dist.size)
    searches.push(sum)
  }
  return new Analysis(adj.size, degrees, searches)
}

const checksum = (r: Analysis): u32 => {
  let h = mix(0x811c9dc5, toU32(r.nodes))
  let acc: u32 = 0
  for (const deg of r.degrees.keys()) {
    const count = r.degrees.get(deg) ?? 0
    acc = acc + mix(toU32(deg), toU32(count))
  }
  h = mix(mix(h, toU32(r.degrees.size)), acc)
  for (let i = 0; i < r.searches.length; i++) {
    h = mix(h, toU32(r.searches[i]))
  }
  return h
}

export const main = (): i32 => {
  const src = new Array<i32>(EDGES)
  const dst = new Array<i32>(EDGES)
  buildEdges(src, dst)
  let r: Analysis | null = null
  for (let i = 0; i < N_WARMUP; i++) {
    r = analyze(src, dst)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    r = analyze(src, dst)
    samples[i] = nowMs() - t0
  }
  if (r === null) {
    return 1
  }
  printResult(medianUs(samples), checksum(r), toI64(EDGES), 3, N_RUNS)
  return 0
}
