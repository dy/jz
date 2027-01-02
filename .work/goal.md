# Goal after 1.1.0: a compiler people can trust without checking its work

Set by the owner on 2 January 2027.

Ordinary JavaScript goes in. What comes out answers as JavaScript does or is refused by name, runs fast however it was
written, and comes from a compiler with nothing left to take away.

| | Today | Done when |
|---|---|---|
| Right | New random programs and grids still find silent wrong answers. The last language census had 1,685 of 24,007 tests wrong in at least one place | No known silent wrong answer, and 30 nights in a row of new random programs at every public level find none |
| Useful | three.js's math layer compiles unmodified and is gated | A fixed list of real DSP and plugin packages compiles unmodified and answers as Node does; anything unsupported is refused with its name and line |
| Minimal | `intExprRange` is called from 27 files beside the main range proof; three loop-versioning drivers; `forward-hops.js` stands apart | One owner each for ranges, loop versions and value reuse; any pass whose removal no gate notices is deleted; fewer lines than today (about 203,000) |
| Fast | 8 of 29 held-out programs are slower than V8, the worst 1.39×; jessie is 1.36 to 1.71×; polytri and dict trail another wasm compiler | No benchmark or held-out program is slower than V8, and no wasm compiler leads by more than 8% |
| Generic | 728 data-form cells fall short of their best form, 68 through a runtime call | None through a call or lost SIMD, and no remaining gap costs measurable time. A new program set, picked by a rule written beforehand, stays within 1.5× V8 on first run |
| Quick to build | A 1 MB bundle took 356 s on a 4-processor CI machine | Under one minute |

## Rules

- A row closes when the gap is gone, not when it is explained.
- Right comes before minimal, and minimal before fast.
- Every figure comes from a gate that fails, not from a document.
- One piece at a time, each finished before the next begins.

Order: nightly random programs first, because they guard everything after them. Then the known wrong answers, the three
cleanups (R6, S5, phase 7), the speed rows, and last the new program set.

## The gates

A gate not written yet is the first piece of its row: until it stands, the figure above is a note. "Today" is main at
`2979ac1e0`. Whoever moves a figure writes the new one with its commit and its run.

**Right.**
- To write: a nightly workflow of random programs with new seeds at `false`, `true`, `'size'` and `'speed'` beside Node.
  Today they run by hand; the grids and random programs of 1 and 2 January found faults 239 to 242.
- To write: the known wrong answers as programs in one listing that only shrinks. Today they are a paragraph of
  handover.md, and 226 waits in the queue.
- To write: the census of the 24,007 language tests (30 December, at level 0) as a gate: a test passes, or its program is
  refused by a message that names the form.

**Useful.**
- Stands: `npm run test:three`.
- To write: the same for the list of packages. The list is fixed before the work on it begins, by the owner. Proposed:
  digital-filter, web-audio-api, pcm-convert, periodic-function and the @audio packages, and as many by other authors.

**Minimal.** To write, as lines of the file audit:
- Ranges (R6, the rest of phase 2): no `intExprRange`, `forCounterRange` or `stampCountdowns`; no narrow/int-params.js,
  no program-facts/slot-int-census.js; every reader asks the summary.
- Loop versions (S5): plan/integral-loops.js, type/loop-versioning.js and type/loop-versioning-nest.js, 4,409 lines, are
  one driver with one budget.
- Value reuse (phase 7, S4): optimize/forward-hops.js, 505 lines, is a use of optimize/numbering.js.
- Lines: 202,638 in 491 files of src, module and jzify; the cap only falls.
- Passes: a sweep that turns off each of the 141 names of src/passes.js alone. One that fails no test, opens no cell and
  slows no bench case is deleted.

**Fast.**
- Stands, red: the claims gate. Done: `CLAIM_UNMET` empty, where watr and the self-compile are named today; polytri (2.40
  times C's wasm) and dict (held to 1.25) out of `CLAIM_EXCEPTIONS`. `vm`, whose same code leads on one processor and
  trails on another, stays. Measured since and in no table yet: mapobj takes 1.41 to 1.46 of FTLC's wasm and mapint 1.09
  to 1.12 (53292130543, 53284987551); the reference run brings them in.
- Stands: `heldout.yml`, whose bar goes from 1.5 to V8's own time. Slower at the last contact: havlak 1.39, fasta-node-2
  1.35, fasta 1.29, cd 1.25, richards 1.22, fannkuchredux-node-4 1.12, deltablue 1.10, sieve 1.06.
- Beside the bar, no condition of it: JavaScriptCore on watr, jessie and the self-compile (held to 1.45, 1.4, 1.35), on
  mapint (1.17 to 1.31) and stringify (1.38 to 1.50); and C on libsodium (21 to 24 times its C compiled to wasm; 2.29 to
  2.42 with the four parts in the queue).

**Generic.**
- Stands: test/data-forms.json, 728 cells, 68 by a call, 88 by lost SIMD; test/spellings.json, 44 of 582 cells of how a
  loop is written.
- To write: the time of what is left in either table, on x64, so that a gap is a gap in time.
- Stands: `heldout.yml`, mode `contact`. The rule that picks the set is committed before any of its source is read. The
  ruling of 27 December, no bar on a first contact, stands for 1.1.0's third set.

**Quick to build.** To write: a timed job over the bundle of discussion 124, the program it makes as fast as now. 356 s is
an EPYC 9V45's (1 January); a 7763 took 629.

## What this leaves to 1.1.0

1.1.0 is the base of the architecture, whole: R6 and S2, S5 and phase 7 close there by being gone, not by being listed, and
so do the last cells of phases 1, 3 and 14. The three cleanups of the order above therefore stand ahead of it. The owner,
on 2 January, asked which: "I would not want to spend time to say attaining some programs perf jz is not made for now, like
jz itself - instead I'd say take the path to attain that generic optimal architecture [...] and then from there move into
optimization specifications to attain remaining non-target secondary goals [...] It seems to me it's worthy of finishing
phases and the R steps".

Then a reference run that passes the claims gate, with jessie named in `CLAIM_UNMET` beside watr and the self-compile. What
those three take, and every gap that costs no measurable time, is worked on after the release. A wrong answer is put right
when it is found, before and after.
