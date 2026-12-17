// mapstr.nish.ts: nish port of mapstr.js (same events, sweeps and checksum):
// sessionizing a request log with string-keyed nish Maps. Restated: the object
// literals are classes, RESOURCES is local to buildEvents, and a walk over a Map's
// entries is a walk over keys() with get (nish iterates keys or values, not pairs).

import { wrappingAdd } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 15 // events per pass
const NUSERS: i32 = 4096
const NROUTES: i32 = 96
const WINDOW: i32 = 2048 // a session idle this many events closes
const SWEEP: i32 = 512 // events between sweeps
const BURST: i32 = 48 // hits within one session that earn a ban
const PENALTY: i32 = 1024 // events a ban lasts
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class Session {
  hits: i32 = 0
  bytes: i32 = 0
  first: i32
  last: i32

  constructor(first: i32, last: i32) {
    this.first = first
    this.last = last
  }
}

class Log {
  routeHits: Map<string, i32>
  sessions: Map<string, Session>
  banned: Map<string, i32>
  dropped: i32
  closed: i32
  closedBytes: i32
  longest: i32

  constructor(routeHits: Map<string, i32>, sessions: Map<string, Session>, banned: Map<string, i32>,
    dropped: i32, closed: i32, closedBytes: i32, longest: i32) {
    this.routeHits = routeHits
    this.sessions = sessions
    this.banned = banned
    this.dropped = dropped
    this.closed = closed
    this.closedBytes = closedBytes
    this.longest = longest
  }
}

const buildEvents = (users: string[], routes: string[], bytes: i32[]): void => {
  const RESOURCES: string[] = ["users", "orders", "items", "carts", "search", "auth", "images", "reviews",
    "stock", "prices", "tags", "stats"]
  let s: u32 = 0x1234abcd
  for (let i = 0; i < bytes.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    const u = (s & 1) === 0 ? toI32((s >>> 1) & 63) : toI32((s >>> 1) & toU32(NUSERS - 1))
    const r = toI32((s >>> 13) % toU32(NROUTES))
    users.push(`user${u}`)
    const ri = r % RESOURCES.length
    routes.push(`/api/v${1 + r % 3}/${RESOURCES[ri]}/${r >>> 2}`)
    bytes[i] = 200 + toI32((s >>> 20) & 4095)
  }
}

// the user's session, opened at event i on a miss
const sessionOf = (sessions: Map<string, Session>, u: string, i: i32): Session => {
  const s = sessions.get(u)
  if (s !== undefined) {
    return s
  }
  const fresh = new Session(i, i)
  sessions.set(u, fresh)
  return fresh
}

const run = (users: string[], routes: string[], bytes: i32[]): Log => {
  const routeHits = new Map<string, i32>()
  const sessions = new Map<string, Session>()
  const banned = new Map<string, i32>()
  let dropped = 0
  let closed = 0
  let closedBytes = 0
  let longest = 0
  for (let i = 0; i < N; i++) {
    const r = routes[i]
    routeHits.set(r, (routeHits.get(r) ?? 0) + 1)
    const u = users[i]
    const until = banned.get(u)
    if (until !== undefined) {
      if (until > i) {
        dropped++
        continue
      }
      banned.delete(u)
    }
    const s = sessionOf(sessions, u, i)
    s.hits += 1
    s.bytes += bytes[i]
    s.last = i
    if (s.hits % BURST === 0) {
      banned.set(u, i + PENALTY)
    }
    if (i % SWEEP === SWEEP - 1) {
      for (const k of sessions.keys()) {
        const v = sessions.get(k)
        if (v !== undefined && i - v.last > WINDOW) {
          closed++
          closedBytes = wrappingAdd(closedBytes, v.bytes)
          if (v.last - v.first > longest) {
            longest = v.last - v.first
          }
          sessions.delete(k)
        }
      }
    }
  }
  return new Log(routeHits, sessions, banned, dropped, closed, closedBytes, longest)
}

const hashStr = (s: string): u32 => {
  let h: u32 = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h = mix(h, toU32(s.charCodeAt(i)))
  }
  return h
}

const checksum = (r: Log): u32 => {
  let h = mix(mix(mix(mix(0x811c9dc5, toU32(r.dropped)), toU32(r.closed)), toU32(r.closedBytes)), toU32(r.longest))
  let acc: u32 = 0
  for (const k of r.routeHits.keys()) {
    acc = acc + mix(hashStr(k), toU32(r.routeHits.get(k) ?? 0))
  }
  h = mix(mix(h, toU32(r.routeHits.size)), acc)
  acc = 0
  for (const k of r.sessions.keys()) {
    const v = r.sessions.get(k)
    if (v !== undefined) {
      acc = acc + mix(mix(hashStr(k), toU32(v.hits)), toU32(v.bytes))
    }
  }
  h = mix(mix(h, toU32(r.sessions.size)), acc)
  acc = 0
  for (const k of r.banned.keys()) {
    acc = acc + mix(hashStr(k), toU32(r.banned.get(k) ?? 0))
  }
  return mix(mix(h, toU32(r.banned.size)), acc)
}

export const main = (): i32 => {
  const users: string[] = []
  const routes: string[] = []
  const bytes = new Array<i32>(N)
  buildEvents(users, routes, bytes)
  let r: Log | null = null
  for (let i = 0; i < N_WARMUP; i++) {
    r = run(users, routes, bytes)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    r = run(users, routes, bytes)
    samples[i] = nowMs() - t0
  }
  if (r === null) {
    return 1
  }
  printResult(medianUs(samples), checksum(r), toI64(N), 3, N_RUNS)
  return 0
}
