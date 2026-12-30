// The population of functions the language calls, kept under keys only the run knows (test/_run-keys.js): each name by
// each way to keep it, a program each, against Node. (An array that holds a conversion of its own is not among them: jz
// joins it whatever it holds.)
import test from 'tst'
import { population, sampled } from './_population.js'
import { CALLED, KEPT, program } from './_run-keys.js'

const all = Object.keys(CALLED).flatMap((called) => Object.keys(KEPT).map((kept) => ({ name: `${called}, ${kept}`, src: program(called, kept), args: [[3]] })))

test(sampled('a function the language calls, under a key of the run: as Node'), () => population('run keys', all, { configs: [0, 2], chunk: 1 }))
test(sampled('a function the language calls, under a key of the run, at speed'), () => population('run keys, at speed', all.filter((_, i) => i % 3 === 0), { configs: ['speed'], chunk: 1 }))
