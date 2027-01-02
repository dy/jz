import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.cwd(), edit = (f, a, b) => { const p = join(root, f), t = readFileSync(p, 'utf8'); if (!t.includes(a)) throw Error('no ' + a); writeFileSync(p, t.replace(a, b)) }
edit('src/static.js', 'ctx.func.place = { held, up }', 'ctx.func.place = { held, up, node }')
edit('src/ir/vars.js', "if (t === 'i32') { const range = intExprRange(name);", "if (t === 'i32') { const range = intExprRange(name); if (name[0] === 'i') { const ch = []; for (let p = ctx.func.place; p; p = p.up) ch.push(p.held.has(name) ? JSON.stringify(p.held.get(name)).slice(6, 32) + ' @ ' + JSON.stringify(p.node).slice(0, 46) : '-'); console.log('R', name, JSON.stringify(range), JSON.stringify(ctx.func.refinements?.get(name)), ch.join(' | '), new Error().stack.split('\\n').slice(2, 14).map(s => s.trim().split(' ')[1] + ':' + s.split(':').slice(-2)[0]).join(' ')) }")
edit('src/optimize/int-narrow.js', "      return [x + '.' + CMP[op], I(n[1], x), I(n[2], x)]", "      console.log('C', x, JSON.stringify(at(n[1])), JSON.stringify(n).slice(0, 200), JSON.stringify(n[1]?.[1]?.[1]?.irange))\n      return [x + '.' + CMP[op], I(n[1], x), I(n[2], x)]")
const c = JSON.parse(readFileSync('probe/kern.json', 'utf8')).cases[1]
const { wat } = await import(join(root, 'test/util.js'))
console.log("WAT<<"); const out = wat(c.src, { optimize: c.opt }); console.log(out.length, c.id, JSON.stringify(c.opt))
