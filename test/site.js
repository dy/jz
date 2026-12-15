// Shared website behavior and the deployed gallery's build contract.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import { LANES } from '../bench/heldout/lane.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const build = (...args) => spawnSync(process.execPath, [join(root, 'scripts/build-site.mjs'), ...args], { encoding: 'utf8' })

// Exercise the shipped pointer controller with a deterministic frame clock. SVG rendering
// is browser-checked; these ports record its paint attributes without a DOM dependency.
async function glint({ count = 1, reduced = false, fine = true, failure = 'http', paper = false, textNodes = [], links = [], scroll = 0 } = {}) {
  const events = new Map(), frames = new Map(), requests = [], mounted = [], selection = { isCollapsed: true }
  const listen = (name, fn) => events.set(name, fn)
  const node = () => ({ attrs: {}, children: [], style: { setProperty(k, v) { this[k] = v } },
    setAttribute(k, v) { this.attrs[k] = String(v) }, append(el) { this.children.push(el) },
    remove() { this.removed = true }, parts: {}, querySelector(name) { return this.parts[name] ??= node() },
    querySelectorAll(name) { return this.parts[name] ??= [node(), node()] } })
  const els = Array.from({ length: count }, () => ({
    rect: { left: 20, top: 40, width: 160, height: 160, bottom: 200 }, children: [],
    append(el) { this.children.push(el) }, getBoundingClientRect() { return this.rect },
    querySelector() { throw new Error('A failed enhancement must preserve the original image') },
  }))
  const motion = { matches: reduced, addEventListener: (_, fn) => listen('motion', fn) }
  const mouse = { matches: fine, addEventListener: (_, fn) => listen('mouse', fn) }
  const classes = new Set()
  const doc = { dataset: { theme: 'dark' }, style: node().style, classList: { contains: name => classes.has(name) }, clientWidth: 1000, clientHeight: 800, addEventListener: listen }
  const gradient = node(), path = node(), defs = node()
  const ruler = { ...node(), querySelector: name => ({ path, defs }[name] || gradient) }
  const sides = { left: '20px', width: '161px' }
  const rules = [{ left: 0, right: 1000, top: 320, width: 1000 }], tables = [], controls = []
  let id = 0, measurements = 0
  const src = readFileSync(join(root, 'assets/glint.js'), 'utf8')
    .replace("import { metal, logoMetal } from './title-metal.js'", 'const metal = () => {}, logoMetal = () => {}')
    .replace('import.meta.url', JSON.stringify('https://jz.test/assets/glint.js'))
  const { light } = await runInNewContext(`(async () => {${src}\nreturn { light }})()`, {
    document: { querySelector: () => paper ? doc : null, addEventListener: listen, getSelection: () => selection,
      querySelectorAll: selector => selector === '.logo, footer .wordmark' ? els : selector === 'a, .lnk' ? links : selector.startsWith('.report') ? controls :
        selector.startsWith('.ruled') ? [...rules.map(rect => ({ getBoundingClientRect: () => rect })), ...(selector.includes('table') ? tables : [])] :
        selector.includes('table') ? tables : selector.startsWith('h1') ? textNodes.filter(el => el.matches(selector)) : [],
      createElement: node, createTreeWalker: el => { const texts = el.texts(); let i = 0; return { nextNode() { return this.currentNode = texts[i++] } } }, createElementNS: (_, tag) => tag === 'svg' ? ruler : node(), documentElement: doc,
      createRange: () => { let fill; return { selectNodeContents(el) { fill = el }, getBoundingClientRect: () => { measurements++; return fill.getBoundingClientRect() } } },
      body: { append(el) { mounted.push(el) }, getBoundingClientRect: () => ({ left: 0 }) } },
    matchMedia: query => query.includes('reduced-motion') ? motion : mouse,
    addEventListener: listen, innerWidth: 1000, innerHeight: 800, scrollY: scroll, URL, NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: el => { measurements++; return el?.computed || sides },
    ResizeObserver: class { constructor(fn) { listen('layout', fn) } observe() {} },
    MutationObserver: class { constructor(fn) { this.fn = fn } observe(target) { listen(target === doc ? 'theme' : 'mutate', this.fn) } },
    requestAnimationFrame: fn => { frames.set(++id, fn); return id },
    fetch: async url => {
      requests.push(String(url))
      if (failure === 'network') throw new Error('offline')
      return { ok: failure !== 'http', text: async () => '<broken' }
    },
    DOMParser: class { parseFromString() { return { documentElement: { localName: 'parsererror' } } } },
  })
  const drain = () => {
    let n = 0
    while (frames.size && n < 100) {
      const batch = [...frames.values()]; frames.clear()
      for (const fn of batch) fn()
      n++
    }
    is(frames.size, 0, 'frame queue drains instead of spinning at rest')
    return n
  }
  return { els, frames, requests, motion, mouse, light, node, drain, doc, classes, ruler, gradient, path, sides, rules, tables, controls, defs,
    mounted, selection,
    measurements: () => measurements,
    emit: (name, event) => events.get(name)?.(event),
    move: (x, y, pointerType = 'mouse') => events.get('pointermove')({ clientX: x, clientY: y, pointerType }),
    paint: () => els[0]?.children[0].style.background,
  }
}

test('site: logo pointer frames coalesce, settle, reset and resume after resize', async () => {
  const g = await glint()
  g.drain()
  const rest = g.paint()
  const angle = paint => Number(paint.match(/from ([\d.e+-]+)deg/)[1])
  g.move(20, 40); g.move(180, 200)
  is(g.frames.size, 1, 'rapid moves share one pending frame')
  g.drain()
  ok(Math.abs(angle(g.paint()) - 135) < .2, 'the highlight faces the final pointer, southeast of the mark')
  g.move(180, 200); is(g.drain(), 1, 'repeating the settled position needs no continuation')
  ok(Math.abs(angle(g.paint()) - 135) < .2, 'the repeated position preserves the highlight direction')
  g.emit('pointerleave'); g.drain()
  const reset = g.paint()
  g.move(180, 200); g.drain()
  g.emit('blur'); g.drain()
  ok(Math.abs(angle(reset) - angle(rest)) < .2, 'exit restores the resting direction')
  ok(Math.abs(angle(g.paint()) - angle(rest)) < .2, 'window blur also restores it')
  g.els[0].rect.width = 0
  g.move(100, 120); is(g.drain(), 1, 'a hidden logo schedules no continuation')
  g.els[0].rect.width = 160
  g.els[0].rect.top = 900
  g.els[0].rect.bottom = 1060
  g.emit('resize'); is(g.drain(), 1, 'an offscreen logo schedules no continuation')
  g.els[0].rect.top = 40
  g.els[0].rect.bottom = 200
  g.emit('scroll'); g.drain()
  ok(!/NaN|Infinity/.test(g.paint()), 'the exact center stays finite after reveal')
})

test('site: logo respects touch and live reduced-motion changes', async () => {
  const g = await glint({ reduced: true })
  g.drain()
  const rest = g.paint()
  g.move(180, 200)
  is(g.frames.size, 0, 'reduced motion ignores pointer moves')
  is(g.paint(), rest, 'static lighting is unchanged')
  g.motion.matches = false; g.emit('motion'); g.drain()
  g.move(180, 200); g.drain()
  ok(g.paint() !== rest, 'turning motion on enables tracking')
  g.motion.matches = true; g.emit('motion')
  is(g.drain(), 1, 'turning motion off resets without interpolation')
  is(g.paint(), rest, 'reduced motion restores the exact resting paint')
  g.motion.matches = false
  g.move(180, 200, 'touch')
  is(g.frames.size, 0, 'touch events on a hybrid device do not animate')
  g.mouse.matches = false; g.emit('mouse'); g.drain()
  g.move(180, 200)
  is(g.frames.size, 0, 'a device without a fine pointer stays still')
})

test('site: failed silver enhancements preserve the original logo and its square lighting', async () => {
  const empty = await glint({ count: 0 })
  is(empty.requests.length, 0, 'no logo means no asset request')
  is(empty.frames.size, 0, 'no logo means no frame work')
  for (const failure of ['http', 'network', 'parse']) {
    const g = await glint({ failure }); g.drain()
    is(g.requests, ['https://jz.test/jz.svg'], 'the canonical asset resolves relative to the module')
    ok(g.paint().startsWith('conic-gradient('), `${failure}: the fallback image keeps its square reflection`)
  }
})

test('site: ruler reflection follows the pointer and remeasures only after layout changes', async () => {
  const g = await glint({ count: 0, paper: true })
  g.drain()
  is(g.requests.length, 0, 'rulers need no logo asset')
  is(g.mounted, [g.ruler], 'only rulers get a light layer; the grid stays static')
  is(g.path.attrs.d, 'M20.5,0V800M180.5,0V800M0,320.5H1000', 'reflection occupies the existing one-pixel dividers')
  const measured = g.measurements()
  g.move(180, 200); g.drain()
  ok(Math.abs(+g.gradient.attrs.cx - 180) + Math.abs(+g.gradient.attrs.cy - 200) < .1, 'light follows viewport pointer coordinates')
  is(g.measurements(), measured, 'pointer-only frames reuse ruler geometry')
  g.doc.dataset.theme = 'light'; g.emit('theme'); g.drain()
  g.move(800, 600); g.drain()
  ok(Math.abs(+g.gradient.attrs.cx - 800) + Math.abs(+g.gradient.attrs.cy - 600) < .1, 'light theme follows the pointer with the same field')
  const lightMeasured = g.measurements()
  g.move(800, 600)
  is(g.drain(), 1, 'repeating a settled light-mode position needs only one frame')
  is(g.measurements(), lightMeasured, 'light-mode pointer frames also reuse divider geometry')
  g.emit('pointerleave'); g.drain()
  ok(Math.abs(+g.gradient.attrs.cx - 500) + Math.abs(+g.gradient.attrs.cy + 160) < .1, 'leaving light mode’s field restores the overhead reflection')
  g.move(800, 600); g.drain()
  const before = { ...g.gradient.attrs }
  g.classes.add('jz-saver')
  g.doc.dataset.theme = 'dark'; g.emit('theme'); g.drain()
  g.move(600, 400); g.drain()
  is(g.gradient.attrs, before, 'fullscreen demos do not animate hidden reflections')
  g.classes.delete('jz-saver')
  g.classes.add('jz-embed'); g.emit('theme'); g.drain()
  is(g.gradient.attrs, before, 'embedded views do not animate hidden reflections')
  g.classes.delete('jz-embed')
  g.doc.dataset.theme = 'dark'; g.emit('theme'); g.drain()
  ok(Math.abs(+g.gradient.attrs.cx - 600) + Math.abs(+g.gradient.attrs.cy - 400) < .1, 'dark resumes at the current pointer')
  g.rules[0].top = 400
  g.emit('layout'); g.drain()
  ok(g.path.attrs.d.endsWith('M0,400.5H1000'), 'expanded content moves the reflection with its divider')
  g.rules[0].top = -1
  g.doc.clientWidth = 640
  g.emit('scroll'); g.drain()
  is(g.path.attrs.d, 'M20.5,0V800M180.5,0V800', 'offscreen dividers are omitted')
  is(g.ruler.attrs.viewBox, '0 0 640 800', 'SVG coordinates match the viewport after resize')
  for (const [top, visible] of [[0, true], [799, true], [800, false]]) {
    g.rules[0].top = top; g.emit('scroll'); g.drain()
    is(g.path.attrs.d.includes(`M0,${top + .5}H1000`), visible, `divider at viewport y=${top}`)
  }
  g.sides.left = 'auto'; g.rules[0].width = 0
  g.emit('resize'); g.drain()
  is(g.path.attrs.d, '', 'missing or hidden dividers produce no invalid path')
  g.doc.dataset.theme = 'light'; g.emit('theme')
  g.motion.matches = true; g.emit('motion'); g.drain()
  is(g.gradient.attrs, { cx: '500', cy: '-160' }, 'reduced motion returns to a static overhead light')
  g.move(10, 10)
  is(g.frames.size, 0, 'reduced motion does not schedule ruler animation')
  is(g.mounted, [g.ruler], 'pointer movement and theme changes never mount a grid light')
})

// A link: elements with their own text-decoration, text nodes that wrap into spans in place.
const link = tree => {
  const element = (spec, parent) => {
    const classes = new Set(), el = { parentElement: parent, kids: [], computed: { textDecorationLine: spec.underline ? 'underline' : 'none' },
      classList: { add: (...n) => n.forEach(c => classes.add(c)), contains: c => classes.has(c) }, classes,
      matches: () => false, closest: () => null }
    el.kids = spec.kids.map(k => typeof k === 'string' ? text(k, el) : element(k, el))
    return el
  }
  const text = (data, parent) => ({ data, parentElement: parent, get textContent() { return this.data },
    replaceWith(span) { parent.kids[parent.kids.indexOf(this)] = span; span.parentElement = parent; span.kids = [] },
    splitText(at) { const tail = text(this.data.slice(at), parent); this.data = this.data.slice(0, at); parent.kids.splice(parent.kids.indexOf(this) + 1, 0, tail); return tail } })
  const root = element(tree, null)
  const texts = el => el.kids.flatMap(k => 'data' in k ? [k] : k.kids ? texts(k) : [])
  root.texts = () => texts(root)
  return root
}
const inks = el => el.kids.flatMap(k => k.className ? [[k.className, k.children.map(t => t.data).join('')]] : k.kids ? inks(k) : [])

test('site: links take the lit underline on the part that owns it, once, ending before a trailing arrow', async () => {
  const card = link({ kids: [{ underline: true, kids: ['nbody'] }, { kids: ['three bodies'] }] })
  const more = link({ underline: true, kids: ['Guide →'] })
  const menu = link({ kids: ['bench'] })
  const empty = link({ underline: true, kids: ['  '] })
  const g = await glint({ count: 0, paper: true, links: [card, more, menu, empty] }); g.drain()
  is([card.classes.has('glare-ul'), card.kids[0].classes.has('glare-ul'), card.kids[1].classes.has('glare-ul')], [false, true, false],
    'a card is lit but only its underlined name takes the line')
  is(inks(card), [['glare-ink', 'nbody'], ['glare-ink', 'three bodies']], 'every word of the card takes the wipe')
  is([more.classes.has('glare-ul'), inks(more)], [true, [['glare-ink', 'Guide'], ['glare-ink glare-tail', ' →']]], 'an underlined link stops its line before the arrow')
  is([menu.classes.has('glare-link'), menu.classes.has('glare-ul')], [true, false], 'a menu link has the wipe without a line')
  is([empty.classes.has('glare-link'), empty.classes.has('glare-ul')], [false, false], 'a link without text is left alone')
  g.emit('resize'); g.drain()
  is(inks(card), [['glare-ink', 'nbody'], ['glare-ink', 'three bodies']], 'relayout never wraps a link twice')
})

test('site: changed text alone never remeasures; added elements and attributes do', async () => {
  const g = await glint({ count: 0, paper: true }); g.drain()
  const measured = g.measurements(), text = { nodeType: 3 }
  g.emit('mutate', [{ type: 'childList', addedNodes: [text], removedNodes: [text] }, { type: 'characterData', addedNodes: [], removedNodes: [] }]); g.drain()
  is(g.measurements(), measured, 'a ticking figure costs no layout')
  g.emit('mutate', [{ type: 'childList', addedNodes: [text, { nodeType: 1 }], removedNodes: [] }]); g.drain()
  ok(g.measurements() > measured, 'a new element is measured')
  const after = g.measurements()
  g.emit('mutate', [{ type: 'attributes', addedNodes: [], removedNodes: [] }]); g.drain()
  ok(g.measurements() > after, 'a changed attribute (hidden, disabled) is measured')
})

test('site: buttons use the logo bevel and tables remain matte', async () => {
  const g = await glint({ paper: true })
  const rect = { left: 20, top: 40, right: 180, bottom: 200, width: 160, height: 160 }
  const button = { disabled: false, classList: { add() {} }, children: [],
    append(el) { this.children.push(el) }, getBoundingClientRect: () => rect }
  g.controls.push(button)
  g.tables.push({ getBoundingClientRect: () => ({ left: 80, right: 800, bottom: 600, width: 720 }) })
  g.drain(); g.move(180, 200); g.drain()
  is(button.children[0].style.background, g.paint(), 'same position gives button and logo the exact same bevel')
  ok(!g.path.attrs.d.includes('600.5'), 'tables contribute no reflected path')
  ok(!g.path.attrs.d.includes('Z'), 'button bevel is its own masked ring, not a ruler rectangle')
  button.disabled = true; g.emit('mutate', [{ type: 'attributes', addedNodes: [], removedNodes: [] }]); g.drain()
  is(button.children[0].style.visibility, 'hidden', 'disabled controls have no bright reflection')
  button.disabled = false; rect.width = 0; g.emit('toggle'); g.drain()
  is(button.children[0].style.visibility, 'hidden', 'collapsed controls have no reflection')
  rect.width = 160; rect.top = 800; rect.bottom = 960; g.emit('scroll'); g.drain()
  is(button.children[0].style.visibility, 'hidden', 'offscreen controls are omitted')
  rect.top = -20; rect.bottom = 140; g.emit('scroll'); g.drain()
  is(button.children[0].style.visibility, '', 'partially visible controls regain their bevel')
  g.doc.dataset.theme = 'light'; g.emit('theme'); g.drain()
  ok(button.children[0].style.background.includes('rgb(0 0 0 /'), 'light mode uses the same bevel in black')
})

test('site: brushed title rims share the cursor light without filters or stat effects', async () => {
  const text = (kind, width = 100, height = 16) => {
    const classes = new Set(), rect = { left: 20, top: 40, width, height, bottom: 40 + height }
    const fill = { textContent: 'Examples', getBoundingClientRect: () => fill.inkRect || rect }
    const outline = { textContent: 'Examples', isConnected: true, style: {} }
    return { textContent: 'Examples', rect, fill, outline, dataset: {},
      matches: selector => selector.split(', ').includes(kind),
      classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name) },
      querySelector: selector => selector === '.title-fill' ? fill : outline,
      style: { setProperty(name, value) { this[name] = value } }, getBoundingClientRect: () => rect }
  }
  const title = text('h1.title'), stat = text('.metrics b'), faq = text('h2'), logo = text('.logo-letters'), textNodes = [title, stat, faq, logo]
  const g = await glint({ paper: true, count: 0, textNodes }); g.drain()
  const at = (x, y) => Math.abs(parseFloat(title.style['--light-x']) - x) + Math.abs(parseFloat(title.style['--light-y']) - y) < .15
  ok(at(480, -200), 'resting titles share the overhead light')
  g.move(70, 48); g.drain()
  ok(at(50, 8), 'reflection uses local CSS pixels')
  const measured = g.measurements()
  g.move(70, 48); is(g.drain(), 1, 'repeated pointer position settles in one frame')
  is(g.measurements(), measured, 'pointer movement reuses measured geometry')
  title.rect.left = 40; title.rect.top = 20; g.emit('scroll'); g.drain()
  ok(at(30, 28), 'scroll remeasures the paint box')
  title.rect.width = 800
  title.fill.inkRect = { left: 60, top: 20, width: 200, height: 16 }
  g.emit('resize'); g.move(160, 28); g.drain()
  const shine = () => ['--shine-x', '--shine-y'].map(name => parseFloat(title.style[name]))
  const centered = () => Math.abs(shine()[0] - 120) + Math.abs(shine()[1] - 8) < .15
  ok(centered(), 'the fill centers on the actual letters inside a wider heading')
  g.move(160, 268); g.drain()
  ok(shine()[1] > 8 && shine()[1] < 68, '240px vertical travel moves the fill less than 60px')
  for (const [x, y] of [[-1e6, -1e6], [1e6, 1e6], [-1e6, -1e6]]) {
    g.move(x, y); g.drain()
    const [sx, sy] = shine()
    ok(sx >= 20 && sx <= 220 && sy >= -52 && sy <= 68, 'far cursors keep the light over the letter bounds with a bounded vertical offset')
  }
  g.move(160, 28); g.drain()
  ok(centered(), 'returning to the same point restores the same gradient')
  title.fill.inkRect.width = 0; title.fill.inkRect.height = 0
  g.emit('resize'); g.drain()
  ok(shine().every(Number.isFinite), 'zero-size ink has finite fallback coordinates')
  title.rect.width = 100; delete title.fill.inkRect
  for (const el of [stat, faq, logo])
    is(Object.keys(el.style), ['setProperty'], 'unrelated glyphs receive no paint updates')
  for (const value of ['2.36×', '2.36×', '1.04×']) {
    stat.textContent = value; g.emit('mutate', [{ type: 'childList', addedNodes: [{ nodeType: 3 }], removedNodes: [{ nodeType: 3 }] }]); g.drain()
    is(g.defs.children.length, 0, 'text updates never allocate SVG blur filters')
  }
  g.emit('pointerleave'); g.drain()
  ok(Number.isFinite(parseFloat(title.style['--shine-y'])), 'leaving retains a finite resting fill position')
  ok(at(460, -180), 'leaving resets the resting reflection')
  g.move(70, 48); g.drain(); g.motion.matches = true; g.emit('motion'); g.drain()
  ok(at(460, -180), 'reduced motion restores static lighting')
  g.move(70, 48); is(g.frames.size, 0, 'reduced motion does not animate')
  g.motion.matches = false; g.emit('motion'); g.drain()
  for (const [width, top] of [[0, 20], [100, 900]]) {
    title.rect.width = width; title.rect.top = top; title.rect.bottom = top + 16
    g.emit('resize'); g.drain(); g.move(120, 130); g.drain()
    ok(at(460, -180), 'hidden and offscreen titles retain their last finite light coordinates')
    g.emit('pointerleave'); g.drain()
  }
})

test('site: silver contours rebuild for text, fonts and wrapping, never for the moving light', async () => {
  const events = new Map(), frames = [], strokes = [], cuts = [], ranges = []
  const listen = (name, fn) => events.set(name, fn)
  const rect = { left: 90, top: 190, width: 200, height: 50 }
  const node = { textContent: 'A', left: 100, top: 190 }
  const nodes = [node], style = { fontStyle: 'normal', fontWeight: '500', fontSize: '42px', fontFamily: 'Futura', letterSpacing: '-.42px', fontKerning: 'auto' }
  let separator = ''
  const fill = { getBoundingClientRect: () => rect, get textContent() { return nodes.map(n => n.textContent).join('') },
    get innerHTML() { return nodes.map(n => n.textContent).join(separator) } }
  const face = { innerHTML: 'A', querySelectorAll: () => [] }
  let ready = false, serial = 0
  const title = { dataset: {}, children: [], querySelector: selector => selector === '.title-outline' ? face : ready ? fill : null,
    style: { setProperty(k, v) { this[k] = v } }, addEventListener: listen,
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 200, height: 50 }),
    append(el) { this.children.push(el); el.isConnected = true } }
  const ctx = { scale() {}, measureText: () => ({ fontBoundingBoxAscent: 30, actualBoundingBoxAscent: 24,
    actualBoundingBoxDescent: 6, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 18 }),
    strokeText: (...args) => strokes.push(args),
    fillText(...args) { cuts.push([this.globalCompositeOperation, ...args]) } }
  const src = readFileSync(join(root, 'assets/title-metal.js'), 'utf8').replaceAll('export function', 'function')
  const env = {
    document: { createElement: tag => tag === 'canvas' ? { getContext: () => ctx, toDataURL: () => `data:image/png;base64,${++serial}` } :
      { style: {}, setAttribute(k, v) { this[k] = v }, replaceChildren(...els) { this.children = els } },
      createTreeWalker: () => { let i = 0; return { nextNode: () => nodes[i++] } },
      createRange: () => { let n, start; return {
        setStart(node, offset) { n = node; start = offset }, setEnd(node, offset) { ranges.push([start, offset]) },
        getBoundingClientRect: () => ({ left: n.left + start * 20, top: n.top, width: 20, height: 40 }) } },
      fonts: { ready: Promise.resolve(), addEventListener: listen } },
    CSS: { supports: () => true }, NodeFilter: { SHOW_TEXT: 4 }, devicePixelRatio: 2,
    ResizeObserver: class { constructor(fn) { listen('layout', fn) } observe() {} },
    MutationObserver: class { constructor(fn) { this.fn = fn } observe(target, options) {
      is({ ...options }, { childList: true, characterData: true, subtree: true }, 'cursor style attributes do not rebuild letter masks')
      listen('mutate', this.fn)
    } },
    getComputedStyle: () => style, addEventListener: listen,
    requestAnimationFrame: fn => { frames.push(fn); return 1 }, title,
  }
  const flush = () => { while (frames.length) frames.shift()() }
  runInNewContext(`(() => {${src}\nmetal(title)})()`, env); await Promise.resolve(); flush()
  is(title.children.length, 0, 'waits for the shared title layers to exist')
  ready = true; events.get('mutate')(); flush()
  const layer = title.children[0], a = layer.children[0]
  is(strokes, [['A', 2, 32]], 'smallest title draws one glyph with space for its outer edge')
  is(cuts, [['destination-out', 'A', 2, 32]], 'subtracts the same glyph to leave a transparent interior')
  ok(a.style.cssText.includes('width:24px;height:44px'), 'mask includes padding for the outside stroke and descenders')
  ok(a.style.cssText.includes('--gx:9px;--gy:11px'), 'light origin accounts for the title padding offset')
  is([layer['aria-hidden'], layer.inert], ['true', true], 'visual masks add no duplicate accessible text or focus targets')
  for (const event of ['mutate', 'layout', 'resize']) events.get(event)()
  is(frames.length, 1, 'layout notifications coalesce'); flush()
  is(layer.children[0], a, 'same text and layout retain the exact cached mask')
  node.textContent = 'B'; events.get('mutate')(); flush()
  is(strokes.at(-1)[0], 'B', 'a different same-sized glyph rebuilds its contour')
  is(face.innerHTML, 'B', 'the silver fill changes with the contour')
  node.textContent = ''; events.get('mutate')(); flush()
  is([layer.children.length, title.dataset.metalReady], [0, 'false'], 'empty text clears stale contours and restores the native fallback')
  is(face.innerHTML, '', 'empty text also clears the silver fill')
  node.textContent = 'A'; nodes.push({ textContent: 'g', left: 100, top: 230 }); rect.height = 90
  events.get('layout')(); flush()
  is(layer.children.length, 2, 'wrapped text keeps both lines')
  ok(layer.children[1].style.cssText.includes('top:38px'), 'descender line uses its actual native line position')
  separator = '<br>'; events.get('mutate')(); flush()
  is(face.innerHTML, 'A<br>g', 'markup-only edits preserve line breaks in the silver fill')
  const count = strokes.length
  events.get('loadingdone')(); flush()
  is(strokes.length, count + 2, 'font loading rebuilds even when the family name and dimensions stay the same')
  rect.width = 0; events.get('layout')(); flush()
  is(title.dataset.metalReady, 'false', 'a hidden title discards obsolete geometry')
  rect.width = 200; node.textContent = '𝑥'; nodes.length = 1
  events.get('layout')(); flush()
  is(ranges.at(-1), [0, 2], 'a surrogate pair is measured as one complete character')
  is(strokes.at(-1)[0], '𝑥', 'revealing the title rebuilds its new glyph')
  is(title.children.length, 1, 'all rebuilds reuse one decorative layer')
  env.title = { dataset: {} }
  env.document.createElement = () => ({ getContext: () => null })
  runInNewContext(`(() => {${src}\nmetal(title)})()`, env)
  is(frames.length, 0, 'unavailable canvas leaves native text intact')
  is(env.title.dataset, {}, 'unavailable canvas never hides the native text')
  env.CSS.supports = () => false
  env.document.createElement = () => { throw Error('unsupported paint must not allocate masks') }
  runInNewContext(`(() => {${src}\nmetal(title)})()`, env)
  is(env.title.dataset, {}, 'missing gradient math also retains the native text')
})

test('site: selection outlines merge inline fragments, follow scroll, clear, and leave editors native', () => {
  const events = new Map(), frames = [], classes = new Set(), parts = []
  const rect = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top })
  const nodes = [
    { nodeType: 3, textContent: 'First link', rects: [rect(20, 30, 90, 50)] },
    { nodeType: 3, textContent: ' next line', rects: [rect(90, 30, 140, 50), rect(20, 54, 100, 74)] },
    { nodeType: 3, textContent: 'outside viewport', rects: [rect(20, 900, 140, 920)] },
  ]
  const range = { commonAncestorContainer: { nodeType: 1 }, startContainer: nodes[0], startOffset: 2,
    endContainer: nodes[2], endOffset: 4, intersectsNode: () => true }
  const selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range }
  const path = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v } }
  const svg = { namespaceURI: 'svg', setAttribute() {}, append() {} }
  const doc = { documentElement: { classList: { toggle(k, on) { if (on) classes.add(k); else classes.delete(k) } } },
    body: { append() {} }, activeElement: { closest: () => null }, getSelection: () => selection,
    createElementNS: (_, tag) => tag === 'svg' ? svg : path,
    createTreeWalker: () => { let i = 0; return { nextNode: () => nodes[i++] } },
    createRange: () => {
      let node
      const part = { selectNodeContents(n) { node = n }, setStart(n, offset) { this.start = [n, offset] },
        setEnd(n, offset) { this.end = [n, offset] }, getClientRects: () => node.rects }
      parts.push(part); return part
    },
    addEventListener: (name, fn) => events.set(name, fn),
  }
  runInNewContext(readFileSync(join(root, 'assets/selection.js'), 'utf8'), {
    document: doc, NodeFilter: { SHOW_TEXT: 4 }, innerHeight: 800,
    addEventListener: (name, fn) => events.set(name, fn), requestAnimationFrame: fn => { frames.push(fn); return 1 },
  })
  const flush = () => { while (frames.length) frames.shift()() }
  is(path.attrs.d, 'M20,30H140V50H20ZM20,54H100V74H20Z', 'wrapped selection has one rectangle per visible line, with adjacent link fragments joined')
  is(parts[0].start, [nodes[0], 2], 'first text slice uses the native start offset')
  is(parts[2].end, [nodes[2], 4], 'last text slice uses the native end offset')
  is([range.startOffset, range.endOffset], [2, 4], 'native selection is untouched for copying')
  ok(classes.has('outline-selection'), 'transparent selection is enabled only with visible outlines')
  nodes[0].rects = [rect(20, 10, 90, 30)]; nodes[1].rects = [rect(90, 10, 140, 30)]
  events.get('scroll')(); events.get('scroll')(); is(frames.length, 1, 'scroll updates coalesce')
  flush(); is(path.attrs.d, 'M20,10H140V30H20Z', 'outlines track the new viewport geometry')
  selection.isCollapsed = true; events.get('selectionchange')(); flush()
  is(path.attrs.d, '', 'clearing the native selection removes outlines')
  ok(!classes.has('outline-selection'), 'clearing restores native highlighting')
  selection.isCollapsed = false; doc.activeElement.closest = () => ({ tagName: 'TEXTAREA' })
  events.get('selectionchange')(); flush(); is(path.attrs.d, '', 'editors retain their native selection')
  doc.activeElement.closest = () => null; doc.getSelection = () => null
  events.get('selectionchange')(); flush(); is(path.attrs.d, '', 'missing selection leaves no overlay')
})

// Run the page's grid controller, mocking only browser/engine boundaries. The numeric
// simulation's JS/WASM parity is covered by grid-current.js; these tests pin its lifecycle.
function gridDemo({ failure, gate = Promise.resolve(), hidden = false, width = 160, height = 240, dpr = 1, viewport = 1280, wordRight = 300, wordTop = 260 } = {}) {
  const events = new Map(), frames = new Map(), sizes = [], draws = [], spawns = []
  const listen = (name, fn) => events.set(name, [...events.get(name) || [], fn])
  const emit = (name, event) => events.get(name)?.forEach(fn => fn(event))
  const rect = { width, height, left: 0, top: 0 }
  const engine = mode => ({
    resize(w, h) { sizes.push([mode, w, h]); this.px = new Uint32Array(w * h); return failure === 'boxed' && mode === 'wasm' ? NaN : this.px },
    configure() {}, spawn(x, y) { spawns.push([mode, x, y]) }, frame() {
      if (failure === 'frame' && mode === 'wasm') throw new Error('trap')
      this.px.fill(mode === 'wasm' ? 11 : 22)
    },
  })
  const wasm = engine('wasm'), js = engine('js'), summary = { focus() { this.focused = true },
    getBoundingClientRect: () => ({ left: parseFloat(info.style.left), right: parseFloat(info.style.left) + 24,
      top: parseFloat(info.style.top) - ctx.scrollY, bottom: parseFloat(info.style.top) - ctx.scrollY + 24 }) }, description = {}
  const picker = { disabled: true, value: 'wasm', setAttribute(k, v) { this[k] = String(v) }, addEventListener: (_, fn) => listen('pick', fn) }, stats = { textContent: 'Loading…' }
  const pop = { style: {}, get offsetWidth() { return Math.min(240, ctx.root.clientWidth - 32) },
    get offsetHeight() { return Math.min(180, ctx.root.clientHeight - 32) },
    getBoundingClientRect() { return { width: this.offsetWidth, height: this.offsetHeight } } }
  const info = { open: true, style: { setProperty(k, v) { this[k] = v } }, querySelector: s => s === 'summary' ? summary : s === '.grid-pop' ? pop : description, contains: () => false, addEventListener: listen }
  const canvas = { style: {}, getBoundingClientRect: () => rect, getContext: () => failure === 'canvas' ? null : {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData: img => draws.push(new Uint32Array(img.data.buffer)[0]),
  } }
  const nodes = { 'grid-current': canvas, 'grid-info': info, 'grid-engine': picker, 'grid-stats': stats,
    'hero-wasm': { getBoundingClientRect: () => ({ right: wordRight, top: wordTop - ctx.scrollY, height: 40 }) } }
  let id = 0
  const ctx = {
    $: key => nodes[key], root: { dataset: { theme: 'dark' }, clientWidth: viewport, clientHeight: 800 },
    document: { hidden, addEventListener: listen, getSelection: () => null, querySelector: () => ({ getBoundingClientRect: () => ({ bottom: rect.height - ctx.scrollY }) }) }, addEventListener: listen,
    performance: { now: () => 1 }, devicePixelRatio: dpr, scrollY: 0,
    getComputedStyle: () => ({ backgroundPositionX: '160px' }),
    Uint32Array, ArrayBuffer, Blob, URL: { createObjectURL: () => 'blob:grid', revokeObjectURL() {} },
    requestAnimationFrame: fn => { frames.set(++id, fn); return id }, cancelAnimationFrame: id => frames.delete(id),
    setTimeout: fn => { events.set('timer', [fn]); return 1 }, clearTimeout() {},
    MutationObserver: class { constructor(fn) { listen('theme', fn) } observe() {} },
    IntersectionObserver: class { constructor(fn) { listen('visible', fn) } observe() {} },
    ResizeObserver: class { constructor(fn) { listen('layout', fn) } observe() {} },
    // the two engines: the source imported as JS, and the prebuilt module fetched with the runtime beside it
    loadJS: async () => { await gate; if (failure === 'source' || failure === 'network') throw new Error('offline'); return js },
    loadWasm: async () => { if (failure === 'network') throw new Error('offline')
      return [{ ok: failure !== 'wasm', arrayBuffer: async () => new ArrayBuffer(8) }, { instantiate: () => ({ exports: wasm }) }] },
  }
  const html = readFileSync(join(root, 'index.html'), 'utf8')
  const source = html.slice(html.indexOf("const cv = $('grid-current')"), html.indexOf('// ── dev tuning panel'))
    .replace("import('./assets/grid-current.js')", 'loadJS()').replace("Promise.all([fetch('assets/grid-current.wasm'), import('./dist/interop.js')])", 'loadWasm()')
  const api = runInNewContext(`(() => {${source}\nreturn { boot, sync }})()`, ctx)
  return { ...api, ctx, picker, stats, info, pop, summary, description, canvas, rect, sizes, draws, spawns, frames, emit,
    tick: (now = 1000) => { const batch = [...frames.values()]; frames.clear(); batch.forEach(fn => fn(now)) },
    select: mode => { if (picker.value !== mode) emit('pick') },
  }
}

test('site: grid engines reuse buffers through WASM → WASM → JS → WASM and stop when hidden', async () => {
  const g = gridDemo()
  await g.boot(); g.tick()
  is(g.draws, [11], 'first frame displays the selected WASM output')
  g.select('wasm'); g.tick(); g.select('js'); g.tick(); g.select('wasm'); g.tick()
  is(g.draws, [11, 11, 22, 11], 'switching displays the selected engine, including a repeated selection')
  is(g.sizes, [['wasm', 160, 240], ['js', 160, 240]], 'switching reuses each engine’s pixel buffer')
  is(g.description.textContent, 'This header animation runs WebAssembly compiled by JZ.', 'description names the actual engine')
  g.ctx.document.hidden = true; await g.sync()
  is(g.frames.size, 0, 'hidden tabs stop requesting frames')
  g.ctx.document.hidden = false; await g.sync()
  is(g.frames.size, 1, 'visible tab resumes exactly one loop')
  g.ctx.root.dataset.theme = 'light'; g.emit('theme')
  is(g.frames.size, 0, 'light mode cancels the loop')
  g.ctx.root.dataset.theme = 'dark'; await g.sync(); g.tick(2000)
  is(g.draws.at(-1), 11, 'dark resumes with the chosen engine')
  g.emit('visible', [{ isIntersecting: false }])
  is(g.frames.size, 0, 'scrolling below the header stops automatic sparkles')
  g.emit('visible', [{ isIntersecting: true }]); await g.sync(); g.tick()
  is(g.draws.at(-1), 11, 'returning to the header resumes the chosen engine')
  is(g.canvas.style.height, '240px', 'automatic canvas ends at the header boundary')
  is([g.info.style.left, g.info.style.top], ['302px', '256px'], 'superscript info follows WASM')
})

test('site: grid info opens above-right and shifts only to clear viewport edges', async () => {
  const position = g => {
    const anchor = g.summary.getBoundingClientRect()
    return [anchor.left + parseFloat(g.pop.style.left), anchor.bottom - parseFloat(g.pop.style.bottom) - g.pop.getBoundingClientRect().height]
  }
  for (const [viewport, wordRight, wordTop, left, top] of [
    [1280, 300, 260, 334, 68], [590, 300, 260, 334, 68],
    [589, 300, 260, 333, 68], [200, 175, 260, 16, 68],
    [260, 10, 260, 16, 68], [1280, 300, 30, 334, 16],
    [1280, 300, 800, 334, 604],
  ]) {
    const g = gridDemo({ viewport, wordRight, wordTop }); await g.boot()
    const [x, y] = position(g)
    is([x, y], [left, top], `${viewport}px viewport / ${wordRight},${wordTop} anchor: placement`)
    ok(x >= 16 && x + g.pop.offsetWidth <= viewport - 16, 'panel stays within both viewport edges')
    ok(y >= 16 && y + g.pop.offsetHeight <= g.ctx.root.clientHeight - 16, 'panel stays within top and bottom viewport edges')
  }
  const g = gridDemo(); await g.boot()
  g.emit('toggle'); is(position(g), [334, 68], 'repeating open preserves the position')
  g.ctx.root.clientWidth = 589; g.emit('resize'); g.emit('timer')
  is(position(g), [333, 68], 'resize shifts one pixel left without dropping the panel over the stats')
  g.ctx.scrollY = 200; g.emit('scroll')
  is(position(g), [333, 16], 'scroll clamps the open panel to the top viewport inset')
  const measure = g.pop.getBoundingClientRect
  g.pop.getBoundingClientRect = () => ({ width: 239.5, height: 180.25 })
  g.emit('toggle')
  is(position(g), [333.5, 16], 'fractional browser dimensions preserve the exact viewport inset')
  g.pop.getBoundingClientRect = measure
  g.emit('keydown', { key: 'Escape' })
  is([g.info.open, g.summary.focused], [false, true], 'Escape closes and restores focus')
  const closed = { ...g.pop.style }; g.ctx.scrollY = 0; g.emit('scroll')
  is(g.pop.style, closed, 'a closed panel does no positioning work')
  g.ctx.root.clientWidth = 900; g.info.open = true; g.emit('toggle')
  is(position(g), [334, 68], 'reopening restores the above-right placement')
  g.ctx.scrollY = 200; g.ctx.root.clientHeight = 160; g.emit('resize'); g.emit('timer')
  is(position(g), [334, 16], 'short viewports keep the height-constrained panel inside the screen')
  g.emit('pointerdown', { target: {} })
  is(g.info.open, false, 'outside click closes the panel')
  g.ctx.root.clientHeight = 800
  for (const [scroll, open] of [[279.5, true], [280, false], [900, false]]) {
    g.ctx.scrollY = scroll; g.info.open = true; g.emit('scroll')
    is(g.info.open, open, `scroll ${scroll}: panel closes when its anchor fully leaves the top edge`)
  }
  g.ctx.scrollY = 0
  for (const [height, open] of [[256.5, true], [256, false]]) {
    g.ctx.root.clientHeight = height; g.info.open = true; g.emit('toggle')
    is(g.info.open, open, `${height}px viewport: panel closes when its anchor fully leaves the bottom edge`)
  }
})

test('site: JS/JZ switch reports its engine and separates frame stats with a comma', async () => {
  const g = gridDemo(); await g.boot()
  is([g.picker.disabled, g.picker['aria-checked']], [false, 'true'], 'ready switch starts on JZ')
  g.tick(1000); g.tick(1600)
  is(g.stats.textContent, '0.00 ms/frame, 3 fps', 'readout uses a comma between values')
  g.emit('pick'); g.tick()
  is([g.picker.value, g.picker['aria-checked'], g.draws.at(-1)], ['js', 'false', 22], 'click selects JS in the UI and renderer')
  g.emit('pick'); g.tick()
  is([g.picker.value, g.picker['aria-checked'], g.draws.at(-1)], ['wasm', 'true', 11], 'next click restores JZ')
})

test('site: header clicks burst through the running engine; controls, selections, light mode and the page below stay still', async () => {
  const g = gridDemo(); await g.boot(); g.tick()
  const click = (x, y, over = {}) => g.emit('click', { button: 0, clientX: x, clientY: y, target: { closest: () => null }, ...over })
  click(80, 60)
  is(g.spawns, [['wasm', .5, .25]], 'a header click bursts from its own point, as a fraction of the canvas')
  click(80, 240); click(80, 60, { target: { closest: () => ({}) } }); click(80, 60, { button: 2 })
  g.ctx.document.getSelection = () => ({ isCollapsed: false }); click(80, 60); g.ctx.document.getSelection = () => null
  is(g.spawns.length, 1, 'below the header, on controls, secondary buttons and finished selections: no burst')
  g.select('js'); g.tick(); click(40, 120)
  is(g.spawns.at(-1), ['js', .25, .5], 'the selected engine draws the burst')
  g.ctx.root.dataset.theme = 'light'; g.emit('theme'); click(80, 60)
  is(g.spawns.length, 2, 'light mode has no current to burst')
})

test('site: grid backing store stays on an integer grid at low and high display scales', async () => {
  for (const [dpr, scale] of [[.25, 1], [.49, 1], [.5, 1], [1.49, 1], [1.5, 2], [3, 2]]) {
    const g = gridDemo({ dpr }); await g.boot(); g.tick()
    is(g.sizes, [['wasm', 160 * scale, 240 * scale]], `DPR ${dpr}: positive integer backing scale`)
    is(g.draws, [11], `DPR ${dpr}: computed pixels reach the canvas`)
  }
})

test('site: grid boot races, a missing source or module, missing canvas and unsupported WASM have honest states', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const slow = gridDemo({ gate })
  slow.ctx.root.dataset.theme = 'light'; slow.emit('theme'); release(); await slow.boot()
  is(slow.frames.size, 0, 'loading after a switch to light cannot start a hidden loop')
  slow.ctx.root.dataset.theme = 'dark'; await slow.sync()
  is(slow.frames.size, 1, 'the loaded engine starts when dark returns')
  for (const failure of ['wasm', 'boxed', 'source', 'network', 'canvas']) {
    const g = gridDemo({ failure }); await g.boot(); g.tick()
    if (failure === 'wasm' || failure === 'boxed') {
      is(g.picker.value, 'js', `${failure}: JS selected`)
      is(g.draws, [22], `${failure}: the JS buffer reaches the canvas`)
      is([g.picker.disabled, g.picker['aria-checked']], [true, 'false'], `${failure}: switch stays on JS when WASM is unavailable`)
      is(g.description.textContent, 'This header animation runs the same JavaScript source.', `${failure}: no false WASM claim`)
    } else if (failure === 'source') {
      is([g.picker.value, g.draws], ['wasm', [11]], 'source: the prebuilt module runs without its JS twin')
      is(g.picker.disabled, true, 'source: nothing to switch to')
    } else {
      is(g.stats.textContent, 'Grid unavailable', `${failure}: failure is visible`)
      is(g.picker.disabled, true, `${failure}: unavailable engines cannot be selected`)
      is(g.frames.size, 0, `${failure}: no empty animation loop`)
    }
  }
  const empty = gridDemo({ width: 0, height: 0 }); await empty.boot(); empty.tick()
  is(empty.sizes, [], 'zero-sized canvas allocates no buffer')
  empty.rect.width = 160; empty.rect.height = 240; empty.emit('resize'); empty.emit('timer'); await empty.sync(); empty.tick()
  is(empty.draws, [11], 'a zero-sized canvas resumes once laid out')
  const trapped = gridDemo({ failure: 'frame' }); await trapped.boot(); trapped.tick()
  is(trapped.stats.textContent, 'Grid unavailable', 'a frame trap is visible')
  is(trapped.frames.size, 0, 'a frame trap stops instead of retrying every frame')
  trapped.select('js'); await trapped.sync(); trapped.tick()
  is(trapped.draws, [22], 'switching to JS recovers from a trapped WASM frame')
})

test('site: dark is the default; explicit light and dark preferences survive navigation', () => {
  const files = ['index.html', 'guide/index.html', 'examples/index.html', 'bench/index.html', '404.html', 'repl/index.html']
  const scripts = files.map(file => [file, readFileSync(join(root, file), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]])
  scripts.push(['theme module', readFileSync(join(root, 'assets/theme.js'), 'utf8')])
  scripts.push(['demo theme', readFileSync(join(root, 'examples/lib/jzdemo.js'), 'utf8').match(/;\(\(\) => \{[\s\S]*?\n\}\)\(\)/)[0]])
  for (const [name, script] of scripts) for (const saved of [null, '', 'dark', 'light', 'invalid', 'blocked']) {
    const dataset = {}, writes = []
    runInNewContext(script, {
      document: { documentElement: { dataset }, querySelectorAll: () => [] }, addEventListener() {},
      localStorage: {
        getItem() { if (saved === 'blocked') throw new Error('storage blocked'); return saved },
        setItem(...args) { writes.push(args) },
      },
    })
    is(dataset.theme, saved === 'light' ? 'light' : 'dark', `${name}: saved ${saved}`)
    is(writes.length, 0, 'initialization does not persist an implicit preference')
  }
  const dataset = {}, writes = [], handlers = []
  runInNewContext(scripts.find(([name]) => name === 'theme module')[1], {
    document: { documentElement: { dataset }, querySelectorAll: () => [{ addEventListener: (_, fn) => handlers.push(fn) }] },
    localStorage: { getItem: () => null, setItem: (...args) => writes.push(args) },
  })
  handlers[0](); is(dataset.theme, 'light', 'first toggle selects light')
  handlers[0](); is(dataset.theme, 'dark', 'second toggle restores dark')
  is(writes, [['theme', 'light'], ['theme', 'dark']], 'only explicit toggles persist')
})

test('site: theme toggles remain usable when storage reads and writes fail', () => {
  const dataset = {}, handlers = []
  let reads = 0, writes = 0
  const script = readFileSync(join(root, 'assets/theme.js'), 'utf8')
  const context = {
    document: { documentElement: { dataset }, querySelectorAll: () => [{ addEventListener: (_, fn) => handlers.push(fn) }] },
    localStorage: {
      getItem() { reads++; throw new Error('read blocked') },
      setItem() { writes++; throw new Error('write blocked') },
    },
  }
  runInNewContext(script, context)
  is(dataset.theme, 'dark', 'blocked storage defaults dark')
  handlers[0](); is(dataset.theme, 'light', 'write failure still changes the displayed theme')
  handlers[0](); is(dataset.theme, 'dark', 'a second toggle still works')
  is(writes, 2, 'each explicit toggle attempts to persist its choice')
  dataset.theme = 'light'
  runInNewContext(script, { ...context })
  is(dataset.theme, 'light', 'module preserves the head snippet’s selected theme')
  is(reads, 1, 'an initialized theme needs no further storage read')
})

test('site: guide is canonical and the sitemap uses its current URL', () => {
  const guide = readFileSync(join(root, 'guide/index.html'), 'utf8')
  ok(guide.includes('<title>Guide | JZ</title>'), 'short page title')
  ok(guide.includes('rel="canonical" href="https://jz.js.org/guide/"'), 'canonical URL')
  const sitemap = spawnSync(process.execPath, [join(root, 'scripts/sitemap.mjs'), root], { encoding: 'utf8' })
  is(sitemap.status, 0, sitemap.stderr)
  ok(sitemap.stdout.includes('<loc>https://jz.js.org/guide/</loc>'), 'guide indexed')
  ok(!sitemap.stdout.includes('/get-started/'), 'old route excluded')
})

test('site: primary menus keep the same destinations and the self-compile badge names a real workflow', () => {
  for (const file of ['index.html', 'guide/index.html', 'examples/index.html', 'bench/index.html', 'floatbeat/index.html', 'examples/lib/jzdemo.js']) {
    const html = readFileSync(join(root, file), 'utf8')
    const nav = html.match(/<nav class="[^"]*site-nav"[^>]*>([\s\S]*?)<\/nav>/)[1]
    const links = [...nav.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)]
    is(links.map(([, href, label]) => [href.replace(/^(\.\.\/)+/, ''), label]),
      [['guide/', 'guide'], ['examples/', 'examples'], ['bench/', 'bench'], ['repl/', 'repl']], file)
  }
  const home = readFileSync(join(root, 'index.html'), 'utf8')
  ok(!home.includes('selfhost.yml'), 'no stale self-host workflow URL')
  ok(home.includes('workflows/self-compile.yml/badge.svg'), 'badge uses self-compile workflow')
  ok(readFileSync(join(root, '.github/workflows/self-compile.yml'), 'utf8').includes('name: self-compile'), 'linked workflow exists')
})

test('site: Pages redeploys after a successful benchmark publication on main', () => {
  const pages = readFileSync(join(root, '.github/workflows/pages.yml'), 'utf8')
  const trigger = pages.match(/  workflow_run:\n([\s\S]*?)(?=\n\S)/)[1]
  ok(trigger.includes('workflows: [bench]') && trigger.includes('types: [completed]'), 'benchmark completion triggers deployment')
  ok(trigger.includes('branches: [main]'), 'completion trigger is restricted to main')
  const condition = pages.match(/    if: >-\n([\s\S]*?)\n    runs-on:/)[1].trim()
  const run = { conclusion: 'success', event: 'schedule', head_repository: { full_name: 'dy/jz' } }
  const allowed = (event_name, workflow_run) => runInNewContext(condition, {
    github: { event_name, repository: 'dy/jz', event: { workflow_run } },
  })
  is(allowed('push'), true, 'ordinary site pushes still deploy')
  is(allowed('workflow_dispatch'), true, 'manual site deployment still works')
  is(allowed('workflow_run', run), true, 'a successful weekly refresh deploys')
  is(allowed('workflow_run', { ...run, event: 'workflow_dispatch' }), true, 'a successful dispatched refresh deploys')
  is(allowed('workflow_run', { ...run, event: 'push' }), false, 'a push gate publishes nothing to deploy')
  for (const conclusion of ['failure', 'cancelled', 'skipped'])
    is(allowed('workflow_run', { ...run, conclusion }), false, conclusion + ' cannot deploy')
  is(allowed('workflow_run', { ...run, event: 'pull_request' }), false, 'PR completion cannot deploy')
  is(allowed('workflow_run', { ...run, head_repository: { full_name: 'fork/jz' } }), false, 'fork completion cannot deploy')
  ok(pages.includes("ref: ${{ github.event_name == 'workflow_run' && 'main' || github.sha }}"), 'checkout includes the later snapshot commit')
  ok(pages.includes('node test/headline.js'), 'deployment gates dataset loading and Perry rendering')
})

// The pipeline's behavior is tested in test/bench-shards.js; this pins how bench.yml
// wires it: gates publish nothing, measurement runs merge and publish through the
// tested scripts, and a failed claim or shard stops the publication.
test('site: benchmark publication runs only from a complete sharded measurement', () => {
  const workflow = readFileSync(join(root, '.github/workflows/bench.yml'), 'utf8')
  const publish = workflow.slice(workflow.indexOf('\n  publish:\n'))
  const bench = workflow.slice(workflow.indexOf('\n  bench:\n'), workflow.indexOf('\n  publish:\n'))
  ok(!/git (push|commit)|bench-publish/.test(bench), 'gate and shard jobs never write to the repository')
  ok(/permissions:\n      contents: read/.test(bench), 'the measuring job holds a read-only token')
  ok(bench.includes('bench/bench.mjs --targets="$TARGETS" --cases="$CASES"'), 'a shard measures its cases on every planned lane')
  ok(bench.includes('test -z "$BENCH_STRICT"'), 'a missing toolchain fails a shard instead of dropping its lane')
  ok(publish.includes('node bench/shards.mjs merge'), 'the shards merge through the tested merger')
  ok(publish.includes("if: ${{ !cancelled() && needs.bench.result != 'success' }}"), 'a failed shard job blocks publication and says how to rerun it')
  ok(/swapoff -a[\s\S]*echo 1000 > \/proc\/self\/oom_score_adj[\s\S]*bench\/bench\.mjs/.test(bench), 'a shard measures without swap, its processes first for the OOM killer')
  ok(/name: bench-shard-\$\{\{ matrix\.index \}\}[\s\S]*?overwrite: true/.test(bench), 'a rerun shard replaces the artifact its lost attempt left')
  ok(/pattern: bench-shard-\*[\s\S]*?run-id: \$\{\{ github\.run_id \}\}/.test(publish), 'publication reads the shards of every attempt of the run')
  ok(/permissions:\n      contents: write\n      actions: read/.test(publish), 'and may list them')
  ok(publish.includes('node test/bench-claims.js'), 'a reference run is gated by the release claims')
  ok(publish.includes('node scripts/bench-publish.mjs --mode="$MODE"'), 'publication goes through the tested publisher')
  ok(publish.includes("if: env.CASES == '' && github.ref == 'refs/heads/main'"), 'only a whole-corpus run on main publishes')
  const plan = workflow.slice(workflow.indexOf('\n  plan:\n'), workflow.indexOf('\n  bench:\n'))
  ok(plan.includes('node bench/shards.mjs plan --mode=$mode'), 'shards are planned from measured wall times')
  for (const pin of ['jsc', 'asc', 'node', 'deno', 'bun']) ok(plan.includes(`${pin}: \${{ steps.versions.outputs.${pin} }}`), `the plan pins ${pin} for every shard and rerun`)
  ok(bench.includes('npx --yes jsvu --os=linux64 "javascriptcore@$JSC"') && bench.includes('JSC_BIN=$HOME/.jsvu/bin/jsc-$JSC'), 'a shard runs the planned JavaScriptCore build')
  ok(/float-lane smoke[\s\S]*?--targets=jz,jz-exact,c-wasm,c-wasm-fast[\s\S]*?"jz-exact"/.test(bench), 'the gate job runs the exact and fast lanes and checks the exact lane\'s answer')
})

// The parts' plan is tested in test/bench-shards.js; this pins how bench.yml runs them.
test('site: the push gate runs as parts the tested planner cuts, the corpus job after them all', () => {
  const workflow = readFileSync(join(root, '.github/workflows/bench.yml'), 'utf8')
  const plan = workflow.slice(workflow.indexOf('\n  plan:\n'), workflow.indexOf('\n  bench:\n'))
  const bench = workflow.slice(workflow.indexOf('\n  bench:\n'), workflow.indexOf('\n  corpus:\n'))
  const corpus = workflow.slice(workflow.indexOf('\n  corpus:\n'), workflow.indexOf('\n  publish:\n'))
  ok(/mode=gate\n[\s\S]*?node bench\/shards\.mjs plan --mode=\$mode/.test(plan), 'a gate\'s parts come from bench/shards.mjs gatePlan')
  ok(bench.includes("timeout-minutes: ${{ matrix.kind == 'gate' && 60 || 340 }}"), 'a gate part stops at an hour')
  ok(/BENCH_PART: \$\{\{ matrix\.part \}\}\n          BENCH_ROWS: [^\n]+\n        run: node test\/bench\.js/.test(bench), 'each part runs test/bench.js by BENCH_PART')
  ok(!workflow.includes('run: npm run test:bench'), 'no job runs the whole gate')
  for (const run of ['node test/ecosystem-perf.js', 'node test/bench-merge.js', 'node test/index.js native-lowering'])
    ok(bench.includes(`if: \${{ !cancelled() && matrix.part == 'rest' }}\n        run: ${run}`), `the rest part runs ${run} whatever the checks before it answered`)
  ok(/name: bench-gate-rows-\$\{\{ matrix\.index \}\}[\s\S]*?if-no-files-found: error/.test(bench), 'a case part leaves its rows')
  ok(corpus.includes('needs: [plan, bench]') && corpus.includes('!cancelled()') && corpus.includes('BENCH_PART: corpus'), 'the corpus job runs after every part, failed ones included')
  ok(/pattern: bench-gate-rows-\*[\s\S]*?merge-multiple: true/.test(corpus), 'over the rows of every case part')
})

// The held-out lane's behavior is tested in test/bench-claims.js; this pins how
// heldout.yml wires it: by hand only, V8 alone in a dry run, a contact on main alone,
// and the record written by its own job through the tested script.
test('site: the held-out lane runs by hand, V8 alone when dry, and records a contact on main', () => {
  const workflow = readFileSync(join(root, '.github/workflows/heldout.yml'), 'utf8')
  const on = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\nconcurrency:\n'))
  ok(on.includes('  workflow_dispatch:\n') && !/\n  (push|pull_request|schedule|workflow_run):/.test(on), 'dispatched by hand only')
  ok(/options: \[dry, contact\]\n        default: dry/.test(on), 'dry unless asked')
  const call = workflow.slice(workflow.indexOf('\n  run:\n'), workflow.indexOf('\n  record:\n'))
  const record = workflow.slice(workflow.indexOf('\n  record:\n'))
  // (each set is measured by heldout-set.yml, which the lane alone calls)
  const set = readFileSync(join(root, '.github/workflows/heldout-set.yml'), 'utf8'), run = set.slice(set.indexOf('\njobs:\n'))
  ok(call.includes('uses: ./.github/workflows/heldout-set.yml') && call.includes('set: ${{ matrix.set }}') && call.includes('mode: ${{ inputs.mode }}'), 'each set in the set workflow, with the run\'s mode')
  ok(/^on:\n  workflow_call:\n/m.test(set) && !/\n  (push|pull_request|schedule|workflow_run|workflow_dispatch):/.test(set.slice(0, set.indexOf('\njobs:\n'))), 'which nothing else starts')
  const reads = /permissions:\n      contents: read\n      actions: read\n/
  ok(!/git (push|commit)|--publish/.test(call + run) && reads.test(call) && reads.test(run), 'the measuring job writes nothing to the repository')
  const lanes = run.split('\n      - ').filter(step => /bench\/bench\.mjs|porf|jsvu|setup-deno|setup-bun/.test(step))
  ok(lanes.length === 5 && lanes.every(step => step.includes("inputs.mode == 'contact'")), 'a dry run installs no lane and builds no jz: V8 alone runs the drivers')
  ok(run.includes('node scripts/heldout.mjs check "$RUNNER_TEMP/heldout/cases"'), 'V8 runs every driver and the set\'s own check')
  ok(run.includes('node scripts/heldout.mjs registered "$RUNNER_TEMP/heldout/cases"'), 'a contact refuses a program registered under another compiler')
  ok(run.includes(`node bench/bench.mjs --targets=${LANES.join(',')} --paired=6`), 'and measures the record\'s lanes (bench/heldout/lane.mjs LANES), jz at speed and exact beside every engine, in paired rounds')
  ok(run.includes('JZ_BENCH_ORACLE: source'), 'against V8\'s result of the unmodified source')
  ok(workflow.includes('[ "$MODE" = contact ] && [ "$GITHUB_REF" != refs/heads/main ]'), 'a contact runs on main alone')
  ok(record.includes("inputs.mode == 'contact'") && /permissions:\n      contents: write\n      actions: read/.test(record), 'the record job alone may write, for a contact')
  ok(record.includes('node scripts/heldout.mjs record "$run/cases" "$run/bench.json" --publish'), 'through the tested script')
})

// A contact is measured on one CPU model: a hosted runner is one of several, and jz's time
// against a JIT's reads by the model (heldout-set.yml, its header). The set's job is drawn six
// times, one after another; the first step of each decides whether the draw takes the set, and
// every later step runs for the draw that took it alone. The step's script is run here as the
// runner runs it, `gh` a stand-in answering how many artifacts of the set's name the run holds.
test('site: a held-out contact is measured on the pinned CPU alone, by the first of six draws that is one', () => {
  const set = readFileSync(join(root, '.github/workflows/heldout-set.yml'), 'utf8')
  ok(/max-parallel: 1\n      matrix:\n        draw: \[1, 2, 3, 4, 5, 6\]\n/.test(set) && set.includes('DRAWS: 6\n'), 'six draws, one after another')
  const steps = set.slice(set.indexOf('\n    steps:\n')).split(/\n      - /).slice(1)
  ok(steps[0].startsWith('id: draw\n') && steps.length > 10 && steps.slice(1).every(step => step.includes("steps.draw.outputs.go == 'true'")), 'every step after the draw is the taken draw\'s alone')
  ok(steps[0].includes('/actions/runs/$GITHUB_RUN_ID/artifacts?name=heldout-$SET"') && /name: heldout-\$\{\{ inputs\.set \}\}\n/.test(steps[steps.length - 1]), 'a set is taken once its artifact is in the run')
  const pinned = set.match(/\n  PINNED_CPU: (.+)\n/)[1]
  const script = steps[0].slice(steps[0].indexOf('run: |\n') + 7).split('\n').map(line => line.replace(/^ {10}/, '')).join('\n')
  const dir = mkdtempSync(join(tmpdir(), 'jz-draw-'))
  try {
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "$TAKEN"\n', { mode: 0o755 })
    const take = (mode, draw, cpu, taken = 0) => {
      writeFileSync(join(dir, 'cpuinfo'), `processor\t: 0\nvendor_id\t: x\nmodel name\t: ${cpu}\nprocessor\t: 1\nmodel name\t: ${cpu}\n`)
      writeFileSync(join(dir, 'out'), '')
      const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, CPUINFO: join(dir, 'cpuinfo'),
        GITHUB_OUTPUT: join(dir, 'out'), GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', TAKEN: String(taken), MODE: mode, SET: 'awfy', DRAW: String(draw), DRAWS: '6', PINNED_CPU: pinned } })
      return `${r.status} ${readFileSync(join(dir, 'out'), 'utf8').trim() || 'left'}`
    }
    const other = 'AMD EPYC 7763 64-Core Processor'
    is(take('contact', 1, pinned), '0 go=true', 'a contact on the pinned model takes the set')
    is(take('contact', 4, pinned), '0 go=true', 'at any draw')
    is(take('contact', 1, other), '0 left', 'a contact on another model leaves it to the next draw')
    is(take('contact', 5, other), '0 left', 'as far as the fifth')
    is(take('contact', 6, other), '1 left', 'the last draw fails where none was the pinned model')
    is(take('contact', 6, pinned), '0 go=true', 'and takes the set where it is one')
    is(take('contact', 3, pinned, 1), '0 left', 'a set an earlier draw took is left, on the pinned model too')
    is(take('contact', 6, other, 1), '0 left', 'and the last draw does not fail for it')
    is(take('dry', 1, other), '0 go=true', 'a dry run takes the first draw on any model')
    is(take('dry', 2, pinned), '0 left', 'and that draw alone')
    is(take('dry', 2, other, 1), '0 left', 'taken or not')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('site: a measurement run that lost a shard is rerun once, failed jobs only', () => {
  const retry = readFileSync(join(root, '.github/workflows/bench-retry.yml'), 'utf8')
  ok(/workflow_run:\n    workflows: \[bench\]\n    types: \[completed\]/.test(retry), 'runs when a bench run completes')
  const condition = retry.match(/    if: >-\n([\s\S]*?)\n    runs-on:/)[1].trim()
  const allowed = workflow_run => runInNewContext(condition, { github: { event: { workflow_run } } })
  const run = { conclusion: 'failure', run_attempt: 1, event: 'schedule' }
  is(allowed(run), true, 'a failed weekly run is retried')
  is(allowed({ ...run, event: 'workflow_dispatch' }), true, 'so is a failed dispatched one')
  is(allowed({ ...run, run_attempt: 2 }), false, 'once only')
  for (const event of ['push', 'pull_request']) is(allowed({ ...run, event }), false, `a ${event} gate is never retried`)
  for (const conclusion of ['success', 'cancelled']) is(allowed({ ...run, conclusion }), false, `a ${conclusion} run is not retried`)
  ok(retry.includes('gh run rerun "$RUN" --failed'), 'reruns failed jobs, keeping the shards that succeeded')
  ok(retry.includes('test(" shard [0-9]+:")'), 'only when a shard job failed, not a refused claim')
})

test('site: gallery stays current and renders into the deployment directory', () => {
  const checked = build('--check')
  is(checked.status, 0, checked.stderr)
  const html = readFileSync(join(root, 'examples/index.html'), 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'jz-gallery-'))
  try {
    mkdirSync(join(dir, 'examples'))
    const file = join(dir, 'examples/index.html')
    const stale = html.replace(/<!-- gallery:start -->[\s\S]*?<!-- gallery:end -->/, '<!-- gallery:start --><!-- gallery:end -->')
    writeFileSync(file, stale)
    is(build(dir, '--check').status, 1, 'stale deployment is detected')
    is(readFileSync(file, 'utf8'), stale, 'check mode does not write')
    is(build(dir).status, 0, 'deployment generation succeeds')
    is(readFileSync(file, 'utf8'), html, 'deployment includes the complete static gallery')
    is(build(dir, '--check').status, 0, 'generation is idempotent')

    const start = '<!-- gallery:start -->', end = '<!-- gallery:end -->'
    for (const invalid of ['', start, end, end + start, start + start + end, start + end + end, start + end + start + end]) {
      writeFileSync(file, invalid)
      const result = build(dir)
      is(result.status, 1, 'reject malformed markers: ' + JSON.stringify(invalid))
      ok(result.stderr.includes('Expected one gallery block'), 'actionable marker error')
      is(readFileSync(file, 'utf8'), invalid, 'malformed template is never overwritten')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('site: catalog empty → A → A → B escapes text and replaces only the gallery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-gallery-'))
  try {
    mkdirSync(join(dir, 'scripts'))
    mkdirSync(join(dir, 'examples'))
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
    copyFileSync(join(root, 'scripts/build-site.mjs'), join(dir, 'scripts/build-site.mjs'))
    const file = join(dir, 'examples/index.html')
    const catalog = rows => writeFileSync(join(dir, 'examples/examples.js'), `export const examples = ${JSON.stringify(rows)}`)
    const run = () => spawnSync(process.execPath, [join(dir, 'scripts/build-site.mjs')], { encoding: 'utf8' })
    const read = () => readFileSync(file, 'utf8')
    writeFileSync(file, '<header>keep</header><!-- gallery:start -->stale<!-- gallery:end --><footer>keep</footer>')
    catalog([])
    is(run().status, 0, 'empty catalog builds')
    is(read(), '<header>keep</header><!-- gallery:start -->\n\n<!-- gallery:end --><footer>keep</footer>', 'zero cards; surrounding markup preserved')

    catalog([{ name: 'a', title: 'A "quoted" & <tag>', blurb: "it's <safe> & costs $&" }])
    is(run().status, 0, 'single-entry catalog builds')
    const a = read()
    ok(a.includes('alt="A &quot;quoted&quot; &amp; &lt;tag&gt;"'), 'attribute text escaped')
    ok(a.includes('it&#39;s &lt;safe&gt; &amp; costs $&amp;'), 'body text escaped; replacement metacharacters literal')
    is(run().status, 0, 'same catalog builds again')
    is(read(), a, 'A → A is byte-identical')

    catalog([{ name: 'b', title: 'B', blurb: 'new caption' }])
    is(run().status, 0, 'changed catalog builds')
    const b = read()
    is((b.match(/class="cell"/g) || []).length, 1, 'A → B replaces, rather than appends')
    ok(b.includes('href="./b/"') && b.includes('new caption') && !b.includes('href="./a/"'), 'only the new entry remains')
    ok(b.startsWith('<header>keep</header>') && b.endsWith('<footer>keep</footer>'), 'A → B preserves surrounding markup')

    catalog([null])
    is(run().status, 1, 'invalid entry fails the build')
    is(read(), b, 'invalid catalog leaves the last valid page untouched')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
