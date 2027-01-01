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
  function A(i, j) {
    return 1 / ((i + j) * (i + j + 1) / 2 + i + 1);
  }
  function Au(u, v, n) {
    for (let i = 0; i < n; i++) {
      let t = 0;
      for (let j = 0; j < n; j++) t += A(i, j) * u[j];
      v[i] = t;
    }
  }
  function Atu(u, v, n) {
    for (let i = 0; i < n; i++) {
      let t = 0;
      for (let j = 0; j < n; j++) t += A(j, i) * u[j];
      v[i] = t;
    }
  }
  function AtAu(u, v, w, n) {
    Au(u, w, n);
    Atu(w, v, n);
  }
  function spectralnorm(n) {
    const u = new Float64Array(n), v = new Float64Array(n), w = new Float64Array(n);
    let vv = 0, vBv = 0;
    for (let i = 0; i < n; i++) u[i] = 1;
    for (let i = 0; i < 10; i++) {
      AtAu(u, v, w, n);
      AtAu(v, u, w, n);
    }
    for (let i = 0; i < n; i++) {
      vBv += u[i] * v[i];
      vv += v[i] * v[i];
    }
    return Math.sqrt(vBv / vv);
  }
  programConsole.log(spectralnorm(+programProcess.argv[2]).toFixed(9));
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
