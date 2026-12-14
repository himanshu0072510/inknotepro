// Eraser e2e: the two shapes an eraser comes in and the highlighter-only setting.
//
//   - the whole-stroke rubber: whatever the swipe touches leaves the page in one piece — the
//     ends of a stroke go even though the eraser only crossed its middle — and one undo puts
//     it back pixel for pixel;
//   - the partial (pixel) eraser: the swipe cuts the strokes it crosses where it crossed them,
//     the cut is shown while the pointer is still down, the page is not written to until the
//     pointer lifts, and the whole swipe is then one undo entry;
//   - highlighter only: the eraser takes highlighter away and leaves ink alone, in either mode.
//
// Everything is measured on the real ink layer and read back out of IndexedDB, in page
// coordinates the way a writer works (the app opens filled to the screen, so the suite asks
// for the whole page first).
const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await (await import('node:fs/promises')).mkdir(OUT, { recursive: true })

class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); this.errors = []; ws.onmessage = (m) => this._m(m.data) }
  static async open(u) { const ws = new WebSocket(u); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej }); return new CDP(ws) }
  _m(d) {
    const m = JSON.parse(d)
    if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); return }
    if (m.method === 'Runtime.exceptionThrown') this.errors.push('exception: ' + (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await (await import('node:fs/promises')).writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async pen(type, x, y, force = 0.5) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(240)
  }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`)) }
  async clickText(re) {
    const b = await this.box(`[...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('control not found: ' + re)
    await this.click(b.x, b.y)
  }
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('element not found: ' + expr)
    await this.click(b.x, b.y)
  }
}

const results = []
const check = (label, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`) }

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
// a headless tab in the background produces no frames, so canvas work stalls without this
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1200)

/* --------------------------------- probes --------------------------------- */

/** The page the app is showing: its strokes, what tool each came from, how many samples each
 *  carries — straight out of IndexedDB, so nothing the app merely *shows* can fool a check. */
const PAGE_STROKES = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  const meta = nbs.find((n) => n.id === nbId)
  const byId = new Map(all.map((p) => [p.id, p]))
  const listed = (meta?.pageIds || []).map((id) => byId.get(id)).filter(Boolean)
  const extra = all.filter((p) => p.notebookId === nbId && !(meta?.pageIds || []).includes(p.id))
  const page = (listed.length ? listed : extra)[0] || { strokes: [] }
  return JSON.stringify(page.strokes.map((s) => ({ tool: s.tool, points: s.points.length })))
})()`
const strokes = async () => {
  // the page is autosaved on a debounce: wait for the app to have written it before reading it
  // back, or a check can catch IndexedDB mid-write and see the state from one edit ago
  for (let i = 0; i < 30; i++) {
    const label = await cdp.eval(`document.querySelector('.save-label')?.textContent?.trim() || ''`)
    if (/Saved/.test(label)) break
    await sleep(100)
  }
  return JSON.parse(await cdp.eval(PAGE_STROKES))
}
const tools = (list) => list.map((s) => s.tool).join(',')

/** Ink (non-transparent) pixels on the committed layer — the page as it is really drawn. */
const INK_PX = `(() => {
  const c = document.querySelector('canvas[data-layer="ink"]')
  if (!c) return -1
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let n = 0
  for (let i = 3; i < d.length; i += 4) if (d[i] > 12) n++
  return n
})()`
/** FNV-1a over the ink layer: the same number means the same ink, pixel for pixel. */
const DIGEST = `(() => {
  const c = document.querySelector('canvas[data-layer="ink"]')
  if (!c) return 0
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let hash = 2166136261
  for (let i = 0; i < d.length; i++) { hash ^= d[i]; hash = Math.imul(hash, 16777619) }
  return hash >>> 0
})()`
/** Ink pixels inside a client-coordinate box, mapped through the canvas's own rect. */
const inkIn = (x0, y0, x1, y1) => `(() => {
  const c = document.querySelector('canvas[data-layer="ink"]')
  if (!c) return -1
  const r = c.getBoundingClientRect()
  const sx = c.width / r.width, sy = c.height / r.height
  const x = Math.max(0, Math.round((${x0} - r.left) * sx))
  const y = Math.max(0, Math.round((${y0} - r.top) * sy))
  const w = Math.max(1, Math.round((${x1} - ${x0}) * sx))
  const h = Math.max(1, Math.round((${y1} - ${y0}) * sy))
  const d = c.getContext('2d').getImageData(x, y, Math.max(1, Math.min(w, c.width - x)), Math.max(1, Math.min(h, c.height - y))).data
  let n = 0
  for (let i = 3; i < d.length; i += 4) if (d[i] > 12) n++
  return n
})()`
const inkInBox = (b) => cdp.eval(inkIn(b[0], b[1], b[2], b[3]))

/** Draw with the stylus, interpolating between control points like a real digitizer. */
async function penStroke(pts, stepMs = 6) {
  const steps = []
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 3))
    for (let k = 1; k <= n; k++) steps.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n })
  }
  await cdp.pen('mousePressed', pts[0].x, pts[0].y)
  for (const s of steps) { await cdp.pen('mouseMoved', s.x, s.y); await sleep(stepMs) }
  const last = steps.length ? steps[steps.length - 1] : pts[0]
  await cdp.pen('mouseReleased', last.x, last.y)
  await sleep(700)
}

/* -------------------------------- the editor ------------------------------- */

await cdp.clickText('New Notebook')
await cdp.clickText('Create notebook')
await sleep(1700)
check('editor open', await cdp.eval('!!document.querySelector(".page-view")'))
await cdp.clickText('Fit to screen')
await sleep(600)

// the presets are remembered across runs (and the browser profile is shared), so start from a
// knowable pen: Ballpoint from the palette the pen button opens
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(300)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Ballpoint/.test(b.textContent))`)
await sleep(200)

const view = await cdp.eval(`(() => {
  const r = document.querySelector('.page-view').getBoundingClientRect()
  const s = document.querySelector('.stage').getBoundingClientRect()
  const top = Math.max(r.top, s.top)
  return { left: r.left, top, width: r.width, height: Math.min(r.bottom, s.bottom) - top }
})()`)

/* ---------------------------- 1. the two erasers --------------------------- */

await cdp.clickText('Eraser \\(E\\)')
const segCount = await cdp.eval(`document.querySelectorAll('.seg .seg-btn').length`)
check('the eraser comes with a shape switch', segCount === 2, `${segCount} buttons`)
await cdp.clickExpr(`[...document.querySelectorAll('.seg-btn')].find((b) => /Whole stroke/.test(b.textContent))`)
check(
  'the whole-stroke rubber is one side of it',
  /Whole stroke/.test(await cdp.eval(`document.querySelector('.seg-btn.active')?.textContent || ''`)),
  await cdp.eval(`document.querySelector('.seg-btn.active')?.textContent || ''`),
)
// the switch belongs to the eraser: it is gone the moment another tool is in hand
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(250)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Ballpoint/.test(b.textContent))`)
await sleep(250)
check('the eraser options go with the eraser', !(await cdp.eval(`!!document.querySelector('.seg')`)))
await cdp.clickText('Eraser \\(E\\)')

const sizeSet = await cdp.eval(`(() => {
  const el = document.querySelector('input[aria-label="Eraser size"]')
  if (!el) return 'missing'
  const proto = Object.getPrototypeOf(el)
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '28')
  el.dispatchEvent(new Event('change', { bubbles: true }))
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return el.value
})()`)
check('the eraser has a size', sizeSet === '28', sizeSet)

const onlyBox = `document.querySelector('.eraser-option input[type="checkbox"]')`
const onlyOn = await cdp.eval(`${onlyBox}?.checked === true`)
if (onlyOn) await cdp.clickExpr(onlyBox)
check('the highlighter-only switch starts off', (await cdp.eval(`${onlyBox}?.checked === false`)))

/* ------------------------- 2. the whole-stroke rubber ---------------------- */

const midX = view.left + view.width * 0.5
const yA = view.top + view.height * 0.3
const wave = (y0) => [
  { x: view.left + view.width * 0.16, y: y0 },
  { x: view.left + view.width * 0.34, y: y0 + 6 },
  { x: view.left + view.width * 0.5, y: y0 - 6 },
  { x: view.left + view.width * 0.66, y: y0 + 6 },
  { x: view.left + view.width * 0.84, y: y0 },
]
// the eraser's settings are settled: hand the pen back and write the stroke to erase. The pen
// button opens the palette of pens, and picking one hands the pen over.
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(250)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Ballpoint/.test(b.textContent))`)
await sleep(250)
await sleep(200)
await penStroke(wave(yA))
const drawn = await strokes()
check('a long pen stroke to erase', drawn.length === 1 && drawn[0].points > 40, `${drawn.length} stroke, ${drawn[0]?.points} samples`)
const digestBefore = await cdp.eval(DIGEST)

// boxes: the two ends of the stroke, and the middle the eraser is about to cross
const leftBox = [view.left + view.width * 0.16, yA - 26, view.left + view.width * 0.32, yA + 26]
const rightBox = [view.left + view.width * 0.68, yA - 26, view.left + view.width * 0.84, yA + 26]
const midBox = [midX - 9, yA - 30, midX + 9, yA + 30]
const endsBefore = (await inkInBox(leftBox)) + (await inkInBox(rightBox))
check('both ends of the stroke carry ink', endsBefore > 200, `${endsBefore} px`)

/** Swipe the eraser straight down through the middle of the stroke. */
async function eraseSwipe(x, y0, y1, hold = false) {
  await cdp.pen('mousePressed', x, y0)
  const n = 14
  for (let i = 1; i <= n; i++) {
    await cdp.pen('mouseMoved', x, y0 + ((y1 - y0) * i) / n)
    await sleep(12)
  }
  if (hold) return
  await cdp.pen('mouseReleased', x, y1)
  await sleep(500)
}

/** Undo, and give the autosave a moment: the page is read back out of IndexedDB. */
async function undo() {
  await cdp.clickText('Undo')
  await sleep(1100)
}

// back to the eraser for the swipe: the pen is the tool that writes, not the tool that rubs
await cdp.clickText('Eraser \\(E\\)')
await eraseSwipe(midX, yA - 70, yA + 70)
const afterWhole = await strokes()
check('the whole-stroke rubber takes the stroke whole', afterWhole.length === 0, `${afterWhole.length} strokes left`)
check('not just the bit under it: both ends went', (await cdp.eval(INK_PX)) === 0, `${await cdp.eval(INK_PX)} ink px left`)
await cdp.shot('60-whole-stroke-erased')

await undo()
const undone = await strokes()
check('one undo brings the stroke back', undone.length === 1 && tools(undone) === 'pen', `${undone.length} strokes`)
check('...pixel for pixel', (await cdp.eval(DIGEST)) === digestBefore, `digest ${digestBefore}`)

/* ------------------------------ 3. the pixel eraser ------------------------ */

await cdp.clickExpr(`[...document.querySelectorAll('.seg-btn')].find((b) => /Partial/.test(b.textContent))`)
check(
  'the partial eraser is the other side of the switch',
  /Partial/.test(await cdp.eval(`document.querySelector('.seg-btn.active')?.textContent || ''`)),
)

// hold the swipe at its end: the cut has to be on the canvas before the pointer lifts, and the
// page itself must not have been written to yet — the whole swipe becomes one undo entry
await eraseSwipe(midX, yA - 70, yA + 70, true)
const midHeld = await inkInBox(midBox)
const endsHeld = (await inkInBox(leftBox)) + (await inkInBox(rightBox))
const heldStrokes = await strokes()
check('the cut shows while the eraser is still down', midHeld === 0 && endsHeld > 200, `${midHeld} px in the gap, ${endsHeld} px left`)
check('the page is not written until the pointer lifts', heldStrokes.length === 1, `${heldStrokes.length} strokes in the page`)
await cdp.shot('61-partial-held')
await cdp.pen('mouseReleased', midX, yA + 70)
await sleep(500)

const cut = await strokes()
check('the lift leaves two pieces', cut.length === 2 && tools(cut) === 'pen,pen', `${cut.length} strokes: ${tools(cut)}`)
check('the ink under the eraser is gone', (await inkInBox(midBox)) === 0)
const endsAfter = (await inkInBox(leftBox)) + (await inkInBox(rightBox))
check('the rest of the stroke is still there', endsAfter > 200, `${endsAfter} px`)
check(
  'the pieces are the same ink — same width, same colour',
  Math.abs(endsAfter - endsBefore) / Math.max(1, endsBefore) < 0.12,
  `${endsBefore} → ${endsAfter} px`,
)
await cdp.shot('62-partial-cut')

await undo()
const cutUndone = await strokes()
check('the swipe is one undo entry', cutUndone.length === 1 && tools(cutUndone) === 'pen', `${cutUndone.length} strokes`)
check('...and the stroke is whole again', (await cdp.eval(DIGEST)) === digestBefore)

// a dab with no travel cuts as well: a circle of ink comes out where the nib landed
const dabX = view.left + view.width * 0.4
await cdp.click(dabX, yA)
await sleep(900)
const dabbed = await strokes()
check('a dab cuts too, with no swipe to draw', dabbed.length === 2, `${dabbed.length} strokes`)
check('...and the ink under the nib is gone', (await inkInBox([dabX - 10, yA - 20, dabX + 10, yA + 20])) === 0)
await undo()
check('and a dab undoes as one entry', (await cdp.eval(DIGEST)) === digestBefore)
await cdp.shot('63-dab')

/* ---------------------------- 4. highlighter only -------------------------- */

const yB = view.top + view.height * 0.55
const yC = view.top + view.height * 0.65
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(250)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Ballpoint/.test(b.textContent))`)
await sleep(250)
await penStroke(wave(yB))
await cdp.clickText('Highlighter \\(H\\)')
await penStroke(wave(yC))
const layered = await strokes()
check('an ink pair and a highlighter stroke to sort out', tools(layered) === 'pen,pen,highlighter', tools(layered))

await cdp.clickText('Eraser \\(E\\)')
await cdp.clickExpr(onlyBox)
check('highlighter-only is a switch on the eraser', (await cdp.eval(`${onlyBox}?.checked === true`)))

const inkMid = [midX - 9, yB - 30, midX + 9, yB + 30]
const hlMid = [midX - 9, yC - 30, midX + 9, yC + 30]
const inkMidBefore = await inkInBox(inkMid)
await eraseSwipe(midX, yB - 80, yC + 90)
const sorted = await strokes()
check(
  'highlighter only: the highlighter is cut and the ink is left alone',
  tools(sorted) === 'pen,pen,highlighter,highlighter',
  `${sorted.length} strokes: ${tools(sorted)}`,
)
check('the ink stroke was not touched', (await inkInBox(inkMid)) === inkMidBefore, `${inkMidBefore} px at its middle`)
check('the highlighter has a gap where the eraser passed', (await inkInBox(hlMid)) === 0)
await cdp.shot('64-highlighter-only')

await undo()
const hlBack = await strokes()
check('undo puts the highlighter back', tools(hlBack) === 'pen,pen,highlighter', tools(hlBack))

const presets = await cdp.eval(`localStorage.getItem('inknote.presets') || ''`)
check('the eraser settings are remembered', /"eraserMode":"partial"/.test(presets) && /"eraserHighlighterOnly":true/.test(presets), presets.slice(0, 120))

// the settings are the reader's and the profile is shared between runs: put the eraser back
// the way the app hands it over — whole strokes, nothing filtered out — before leaving
await cdp.clickExpr(`[...document.querySelectorAll('.seg-btn')].find((b) => /Whole stroke/.test(b.textContent))`)
if (await cdp.eval(`${onlyBox}?.checked === true`)) await cdp.clickExpr(onlyBox)
check(
  'the eraser is left the way the app hands it over',
  /Whole stroke/.test(await cdp.eval(`document.querySelector('.seg-btn.active')?.textContent || ''`)) &&
    (await cdp.eval(`${onlyBox}?.checked === false`)),
  await cdp.eval(`document.querySelector('.seg-btn.active')?.textContent || ''`),
)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' | '))

/* ------------------------------ 5. cleaning up ----------------------------- */

// the notebook this suite made goes away again, so a run leaves the profile as it found it;
// note the id while the editor is still open — the library moves the hash on
const madeId = await cdp.eval(`location.hash.replace('#/nb/', '')`)
await cdp.clickText('Back to library')
await sleep(800)

const CLEANUP = (id) => `(async () => {
  const nbId = ${JSON.stringify(id)}
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  await new Promise((res, rej) => {
    const t = db.transaction(['notebooks', 'pages', 'files'], 'readwrite')
    t.objectStore('notebooks').delete(nbId)
    const cur = t.objectStore('pages').openCursor()
    cur.onsuccess = () => { const c = cur.result; if (!c) return; if (c.value.notebookId === nbId) c.delete(); c.continue() }
    t.oncomplete = () => res(true)
    t.onerror = () => rej(t.error)
  })
  return true
})()`
await cdp.eval(CLEANUP(madeId)).catch(() => {})
await sleep(500)
const gone = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks', 'readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  return nbs.some((n) => n.id === ${JSON.stringify(madeId)})
})()`)
check('the notebook this suite made is gone again', gone === false, `id ${madeId.slice(0, 8)}`)

const good = results.filter(Boolean).length
console.log(`\nsummary: ${good}/${results.length} passed`)
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(good === results.length ? 0 : 1)
