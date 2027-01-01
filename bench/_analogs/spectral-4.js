// The spectral norm of a matrix no array holds: written here from the task's public description, bundled as the held-out lane bundles a program.
import { medianUs, mix, printResult } from '../_lib/benchlib.js'

// the program's console and arguments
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
var __run = {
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

// the program
function __program() {
  const n = parseInt(programProcess.argv[2], 10);
  const u = new Array(n), v = new Array(n), tmp = new Array(n);
  const a = (i, j) => 1 / ((i + j) * (i + j + 1) / 2 + i + 1);
  const times = (from, to) => {
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < n; j++) sum += a(i, j) * from[j];
      to[i] = sum;
    }
  };
  const timesTransp = (from, to) => {
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < n; j++) sum += a(j, i) * from[j];
      to[i] = sum;
    }
  };
  const step = (from, to) => {
    times(from, tmp);
    timesTransp(tmp, to);
  };
  for (let i = 0; i < n; i++) {
    u[i] = 1;
    v[i] = 0;
    tmp[i] = 0;
  }
  for (let i = 0; i < 10; i++) {
    step(u, v);
    step(v, u);
  }
  let vBv = 0, vv = 0;
  for (let i = 0; i < n; i++) {
    vBv += u[i] * v[i];
    vv += v[i] * v[i];
  }
  programConsole.log(Math.sqrt(vBv / vv).toFixed(9));
}

const N_WARMUP = 1
const N_RUNS = 5
const ARG = "1000"

const run = () => {
  for (let i = 0; i < N_WARMUP; i++) { __run.start(ARG, false); __program() }
  const samples = new Float64Array(N_RUNS)
  let h = 0, same = 1
  for (let i = 0; i < N_RUNS; i++) {
    __run.start(ARG, false)
    const t0 = performance.now()
    __program()
    samples[i] = performance.now() - t0
    if (i === 0) h = __run.hash()
    else if (__run.hash() !== h) same = 0
  }
  printResult(medianUs(samples), same ? h : mix(h, 1), N_RUNS, 1, N_RUNS)
}

export { run as main }
