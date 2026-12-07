// an-fk2.js: the Benchmarks Game's command line at 10, fk2.node of analogs in the Benchmarks Game's shape (local:.claude/worktrees/tools/lane/clbg),
// bundled by scripts/heldout.mjs: the program's own code, nothing rewritten. Generated
// in the held-out workflow from the pinned files; never edited, never committed.
import { medianUs, mix, printResult } from '../_lib/benchlib.js'

// heldout-shim.js
var hash = 2166136261 | 0;
var keep = false;
var kept = [];
var put = (c) => {
  hash = Math.imul(hash ^ c, 16777619);
  if (keep) kept.push(c);
};
var write = (s) => {
  if (typeof s === "string") for (let i = 0; i < s.length; i++) put(s.charCodeAt(i));
  else for (let i = 0; i < s.length; i++) put(s[i]);
  return true;
};
var programProcess = { argv: ["node", "program"], stdout: { write } };
var programConsole = { log: (...args) => write(args.join(" ") + "\n") };
var __heldout = {
  // a run of the program at size `arg`; `whole` keeps its output for the check
  start: (arg, whole) => {
    programProcess.argv = ["node", "program", arg];
    hash = 2166136261 | 0;
    keep = whole;
    kept = [];
  },
  hash: () => hash >>> 0,
  output: () => kept
};

// heldout:fk2.node
function __program() {
  function fannkuch(n2) {
    var perm = [], perm1 = [], count = [], maxFlips = 0, permCount = 0, checksum = 0, i, r = n2;
    for (i = 0; i < n2; i++) {
      perm[i] = 0;
      perm1[i] = i;
      count[i] = 0;
    }
    while (true) {
      while (r !== 1) {
        count[r - 1] = r;
        r--;
      }
      for (i = 0; i < n2; i++) perm[i] = perm1[i];
      var flips = 0, k;
      while ((k = perm[0]) !== 0) {
        var lo = 0, hi = k, t;
        while (lo < hi) {
          t = perm[lo];
          perm[lo] = perm[hi];
          perm[hi] = t;
          lo++;
          hi--;
        }
        flips++;
      }
      if (flips > maxFlips) maxFlips = flips;
      checksum += permCount % 2 === 0 ? flips : -flips;
      while (true) {
        if (r === n2) return [checksum, maxFlips];
        var perm0 = perm1[0];
        for (i = 0; i < r; i++) perm1[i] = perm1[i + 1];
        perm1[r] = perm0;
        count[r] = count[r] - 1;
        if (count[r] > 0) break;
        r++;
      }
      permCount++;
    }
  }
  var n = +programProcess.argv[2];
  var pf = fannkuch(n);
  programConsole.log(pf[0] + "\nPfannkuchen(" + n + ") = " + pf[1]);
}

const N_WARMUP = 1
const N_RUNS = 5
const ARG = "10"

const run = () => {
  for (let i = 0; i < N_WARMUP; i++) { __heldout.start(ARG, false); __program() }
  const samples = new Float64Array(N_RUNS)
  let h = 0, same = 1
  for (let i = 0; i < N_RUNS; i++) {
    __heldout.start(ARG, false)
    const t0 = performance.now()
    __program()
    samples[i] = performance.now() - t0
    if (i === 0) h = __heldout.hash()
    else if (__heldout.hash() !== h) same = 0
  }
  printResult(medianUs(samples), same ? h : mix(h, 1), N_RUNS, 1, N_RUNS)
}

export { run as main }
