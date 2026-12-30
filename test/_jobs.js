import { positiveInteger } from '../scripts/test-tasks.mjs'

// An ordered file list as at most `n` runs of near-equal weight, every file in
// exactly one. A run is contiguous: neighbours stay in one process, where
// compiler state one file leaves behind still meets the next file's compiles.
// Two files a boundary parts never meet: plan moves the boundaries by a seed. A file
// of a run's weight or more runs alone, or the files before it lengthen its process.
export function shards(files, weight, n) {
  const total = files.reduce((sum, f) => sum + weight(f), 0), out = []
  let run = [], seen = 0
  for (const f of files) {
    if (run.length && out.length < n - 1 && weight(f) * n >= total) { out.push(run); run = [] }
    run.push(f)
    seen += weight(f)
    if (out.length < n - 1 && seen * n >= total * (out.length + 1)) { out.push(run); run = [] }
  }
  if (run.length) out.push(run)
  return out
}

const ring = (files, seed) => {
  const at = files.length ? seed % files.length : 0
  return [...files.slice(at), ...files.slice(0, at)]
}

// The runs a split suite starts, dearest first: three to a process, so the light ones
// started last level the finish (scripts/test-tasks.mjs runTasks gives each next run
// to the first process free). The list is a ring cut from file `seed` on: a seed
// moves every boundary, so over runs of several seeds each file starts a process
// and each pair of neighbours meets in one, which one fixed cut never shows.
export const plan = (files, weight, jobs, seed = 0) => shards(ring(files, seed), weight, jobs * 3)
  .map(run => ({ files: run, weight: run.reduce((sum, f) => sum + weight(f), 0) }))
  .sort((a, b) => b.weight - a.weight)

// A split suite over n machines (test/index.js --slice=<i>/<n>): the ring cut from file
// `seed` into at most n arcs of near-equal weight, none heavier than its share and one
// file. An arc is contiguous, so a machine's processes still take neighbours together
// (plan it with seed 0), and the cut depends on no machine's count of processes.
export const arcs = (files, weight, n, seed = 0) => shards(ring(files, seed), weight, n)

// A file list as n slices for n machines, every file in exactly one: the dearest file
// first goes to the slice lightest so far (bench/shards.mjs packs its cases the same
// way), and a slice lists its files in the list's order. Same inputs, same slices.
export function slices(files, weight, n) {
  positiveInteger(n, 'slices')
  const order = new Map(files.map((f, i) => [f, i]))
  const out = Array.from({ length: n }, () => ({ files: [], weight: 0 }))
  for (const f of files.toSorted((a, b) => weight(b) - weight(a) || order.get(a) - order.get(b))) {
    const s = out.reduce((min, s) => s.weight < min.weight ? s : min)
    s.files.push(f)
    s.weight += weight(f)
  }
  for (const s of out) s.files.sort((a, b) => order.get(a) - order.get(b))
  return out
}

// Measured seconds per file as a weight: a file the table has not timed weighs as
// the dearest timed file of the list, so a new file is never planned as cheap.
export function measured(files, seconds) {
  const dearest = Math.max(1, ...files.map(f => seconds[f]).filter(s => s > 0))
  return f => seconds[f] > 0 ? seconds[f] : dearest
}

// What each file costs, off slices timed on machines of different speeds: `timed` the
// seconds of each slice by file, `before` what the table had. What a file took is its cost
// times its machine's speed: the least squares of their logarithms, each settled in turn
// from the other. A slice's speed starts at the median over its files of what each took to
// what the table had, and that is all one run tells: runs of several commits cut the ring
// elsewhere, so their slices share files, and files that all cost more than the table says
// are told from a slow machine. (A file under half a second in some slice tells no speed in
// any: told by its dear slices alone it would raise their speeds, and the scale, each round.)
export function costsOf(timed, before = {}) {
  const mean = list => list.reduce((sum, x) => sum + x, 0) / list.length
  const middle = list => list.toSorted((a, b) => a - b)[list.length >> 1] ?? 0
  const took = timed.map(slice => Object.entries(slice).map(([f, s]) => [f, Math.log(Math.max(s, 0.01))]))
  const slight = new Set(took.flatMap(slice => slice.filter(([, s]) => s < Math.log(0.5)).map(([f]) => f)))
  const telling = took.map(slice => slice.filter(([f]) => !slight.has(f)))
  let speeds = telling.map(slice => middle(slice.filter(([f]) => before[f] >= 0.5).map(([f, s]) => s - Math.log(before[f]))))
  let cost
  for (let round = 0; round < 2000; round++) {
    const seen = new Map()
    took.forEach((slice, i) => { for (const [f, s] of slice) { const at = seen.get(f); if (at) at.push(s - speeds[i]); else seen.set(f, [s - speeds[i]]) } })
    cost = new Map([...seen].map(([f, list]) => [f, mean(list)]))
    speeds = telling.map((slice, i) => slice.length ? mean(slice.map(([f, s]) => s - cost.get(f))) : speeds[i])
  }
  return Object.fromEntries([...cost].map(([f, c]) => [f, Math.exp(c)]))
}

// Measured seconds per file as a weight, and a file the table has not timed weighs its
// guess (its bytes, say) at the seconds a unit of guess costs the timed files of the
// list. With none of them timed, the guess alone.
export function estimated(files, seconds, guess) {
  const timed = files.filter(f => Object.hasOwn(seconds, f))
  const rate = timed.reduce((sum, f) => sum + seconds[f], 0) / timed.reduce((sum, f) => sum + guess(f), 0) || 1
  return f => Object.hasOwn(seconds, f) ? seconds[f] : guess(f) * rate
}
