// mapobj.nish.ts: nish port of mapobj.js (same graph, order, copies and checksum):
// a module graph's side tables in nish Maps and a Set keyed by object identity.
// Restated: the closures `next` and `copy` are a class and a top-level function
// taking the memo, the object literals are classes, NAMES is local to buildGraph.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 4096 // modules
const ENTRIES: i32 = 64 // entry points copied from the end of the order
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class Module {
  id: i32
  name: string
  size: i32
  deps: Module[]

  constructor(id: i32, name: string, size: i32, deps: Module[]) {
    this.id = id
    this.name = name
    this.size = size
    this.deps = deps
  }
}

class Plan {
  order: Module[]
  depth: Map<Module, i32>
  copies: i32
  distinct: i32
  bytes: i32

  constructor(order: Module[], depth: Map<Module, i32>, copies: i32, distinct: i32, bytes: i32) {
    this.order = order
    this.depth = depth
    this.copies = copies
    this.distinct = distinct
    this.bytes = bytes
  }
}

class XorShift {
  s: u32

  constructor(seed: u32) {
    this.s = seed
  }

  next(): u32 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return s
  }
}

const buildGraph = (): Module[] => {
  const NAMES: string[] = ["react", "lodash", "util", "core", "events", "buffer", "path", "stream", "zlib", "url"]
  const modules: Module[] = []
  const rnd = new XorShift(0x9e3779b9)
  for (let i = 0; i < N; i++) {
    const deps: Module[] = []
    const nDeps = i === 0 ? 0 : toI32(rnd.next() % 5)
    for (let k = 0; k < nDeps; k++) {
      const j = toI32(rnd.next() % toU32(i))
      deps.push(modules[j])
    }
    const ni = toI32(rnd.next() % toU32(NAMES.length))
    const name = NAMES[ni]
    const size = 100 + toI32(rnd.next() % 9900)
    modules.push(new Module(i, name, size, deps))
  }
  return modules
}

const copy = (m: Module, memo: Map<Module, Module>): Module => {
  const hit = memo.get(m)
  if (hit !== undefined) {
    return hit
  }
  const c = new Module(m.id, m.name, m.size, [])
  memo.set(m, c)
  for (let k = 0; k < m.deps.length; k++) {
    c.deps.push(copy(m.deps[k], memo))
  }
  return c
}

const plan = (modules: Module[]): Plan => {
  const indeg = new Map<Module, i32>()
  const users = new Map<Module, Module[]>()
  for (let i = 0; i < modules.length; i++) {
    const m = modules[i]
    if (!indeg.has(m)) {
      indeg.set(m, 0)
    }
    for (let k = 0; k < m.deps.length; k++) {
      const d = m.deps[k]
      indeg.set(m, (indeg.get(m) ?? 0) + 1)
      const u = users.get(d)
      if (u === undefined) {
        const fresh: Module[] = []
        users.set(d, fresh)
        fresh.push(m)
      } else {
        u.push(m)
      }
    }
  }
  const depth = new Map<Module, i32>()
  const order: Module[] = []
  for (let i = 0; i < modules.length; i++) {
    const m = modules[i]
    if ((indeg.get(m) ?? -1) === 0) {
      order.push(m)
      depth.set(m, 0)
    }
  }
  for (let head = 0; head < order.length; head++) {
    const m = order[head]
    const u = users.get(m)
    if (u === undefined) {
      continue
    }
    const d = (depth.get(m) ?? 0) + 1
    for (let k = 0; k < u.length; k++) {
      const v = u[k]
      const dv = depth.get(v)
      if (dv === undefined || dv < d) {
        depth.set(v, d)
      }
      const left = (indeg.get(v) ?? 0) - 1
      indeg.set(v, left)
      if (left === 0) {
        order.push(v)
      }
    }
  }
  const memo = new Map<Module, Module>()
  const seen = new Set<Module>()
  const stack: Module[] = []
  let bytes = 0
  for (let e = order.length - ENTRIES; e < order.length; e++) {
    stack.push(copy(order[e], memo))
    while (stack.length > 0) {
      const c = stack.pop()
      if (!seen.has(c)) {
        seen.add(c)
        bytes += c.size
        for (let k = 0; k < c.deps.length; k++) {
          stack.push(c.deps[k])
        }
      }
    }
  }
  return new Plan(order, depth, memo.size, seen.size, bytes)
}

const checksum = (r: Plan): u32 => {
  let h: u32 = 0x811c9dc5
  for (let i = 0; i < r.order.length; i++) {
    const m = r.order[i]
    h = mix(mix(h, toU32(m.id)), toU32(r.depth.get(m) ?? 0))
  }
  return mix(mix(mix(h, toU32(r.copies)), toU32(r.distinct)), toU32(r.bytes))
}

export const main = (): i32 => {
  const modules = buildGraph()
  let r: Plan | null = null
  for (let i = 0; i < N_WARMUP; i++) {
    r = plan(modules)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    r = plan(modules)
    samples[i] = nowMs() - t0
  }
  if (r === null) {
    return 1
  }
  printResult(medianUs(samples), checksum(r), toI64(N), 3, N_RUNS)
  return 0
}
