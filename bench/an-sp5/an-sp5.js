// an-sp5.js: the Benchmarks Game's command line at 1000, sp5.node of analogs in the Benchmarks Game's shape (local:.claude/worktrees/tools/lane/clbg),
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

// heldout:sp5.node
function __program() {
  function multiplyAv(v) {
    const n = v.length, av = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < n; j++) sum += v[j] / (((i + j) * (i + j + 1) >>> 1) + i + 1);
      av[i] = sum;
    }
    return av;
  }
  function multiplyAtv(v) {
    const n = v.length, atv = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < n; j++) sum += v[j] / (((j + i) * (j + i + 1) >>> 1) + j + 1);
      atv[i] = sum;
    }
    return atv;
  }
  function multiplyAtAv(v) {
    return multiplyAtv(multiplyAv(v));
  }
  function main(n) {
    let u = new Float64Array(n).fill(1), v = u;
    for (let i = 0; i < 10; i++) {
      v = multiplyAtAv(u);
      u = multiplyAtAv(v);
    }
    let vBv = 0, vv = 0;
    for (let i = 0; i < n; i++) {
      vBv += u[i] * v[i];
      vv += v[i] * v[i];
    }
    programConsole.log(Math.sqrt(vBv / vv).toFixed(9));
  }
  main(+programProcess.argv[2] || 100);
}

const N_WARMUP = 1
const N_RUNS = 5
const ARG = "1000"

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
