// an-fk3.js: the Benchmarks Game's command line at 10, fk3.node of analogs in the Benchmarks Game's shape (local:.claude/worktrees/tools/lane/clbg),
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

// heldout:fk3.node
function __program() {
  function fannkuch(n) {
    const perm = new Int32Array(n), perm1 = new Int32Array(n), count = new Int32Array(n);
    let maxFlips = 0, permCount = 0, checksum = 0;
    for (let i = 0; i < n; i++) perm1[i] = i;
    let r = n;
    while (true) {
      while (r !== 1) {
        count[r - 1] = r;
        r--;
      }
      for (let i = 0; i < n; i++) perm[i] = perm1[i];
      let flips = 0, k = perm[0];
      while (k !== 0) {
        const k2 = k + 1 >> 1;
        for (let i = 0; i < k2; i++) {
          const t = perm[i];
          perm[i] = perm[k - i];
          perm[k - i] = t;
        }
        flips++;
        k = perm[0];
      }
      if (flips > maxFlips) maxFlips = flips;
      checksum += permCount % 2 === 0 ? flips : -flips;
      while (true) {
        if (r === n) {
          programConsole.log(checksum + "\nPfannkuchen(" + n + ") = " + maxFlips);
          return;
        }
        const perm0 = perm1[0];
        let i = 0;
        while (i < r) {
          const j = i + 1;
          perm1[i] = perm1[j];
          i = j;
        }
        perm1[r] = perm0;
        count[r] = count[r] - 1;
        if (count[r] > 0) break;
        r++;
      }
      permCount++;
    }
  }
  fannkuch(+programProcess.argv[2]);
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
