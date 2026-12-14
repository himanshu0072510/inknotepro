// Selection transforms e2e: the grips on the selection box, and cut/copy/paste across pages.
//
// Selecting ink is only half a tool: what the hand expects next is to be able to *shape* it.
// The box around a selection carries four corner grips (resize, pivoting on the opposite
// corner) and a stem above it (rotate, snapping to 15°), and the selection can be cut, copied
// and pasted onto another page. All of it through the same undo stack.
//
//   * a marquee selects ink and the box's grips are drawn where the hand will reach for them
//   * dragging a corner scales the ink and its width; the rest of the page is untouched
//   * dragging the stem rotates the ink a quarter turn
//   * copy/paste lands a copy beside the original; cut/paste moves ink to another page
//   * every step is one undo, back to the exact previous shape
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------------------------- CDP ---------------------------------- */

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
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async pen(type, x, y, force = 0.6) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`)) }
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('control not found: ' + expr)
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x, y: b.y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(300)
  }
  async clickText(re) {
    await this.clickExpr(`[...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

/* ------------------------------- page probes ------------------------------ */

/** page-unit coordinates -> screen coordinates (the page is scaled by the fit zoom) */
const SCREEN = (px, py) => `(() => {
  const v = document.querySelector('.page-view')
  if (!v) return 'null'
  const r = v.getBoundingClientRect()
  const z = r.width / v.offsetWidth
  return JSON.stringify({ x: r.left + ${px} * z, y: r.top + ${py} * z, z })
})()`

/** how many accent-coloured (selection chrome) pixels sit within `rad` of a page point */
const ACCENT_AT = (px, py, rad) => `(() => {
  const v = document.querySelector('.page-view')
  const c = v && v.querySelector('canvas[data-layer="ink"]')
  if (!c) return -1
  const k = c.width / v.offsetWidth
  const x = Math.round(${px} * k)
  const y = Math.round(${py} * k)
  const r = Math.max(1, Math.round(${rad} * k))
  const g = c.getContext('2d')
  const d = g.getImageData(Math.max(0, x - r), Math.max(0, y - r), r * 2 + 1, r * 2 + 1).data
  let hit = 0
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] > 40 && d[i] < 90 && d[i + 1] > 70 && d[i + 1] < 150 && d[i + 2] > 180) hit++
  }
  return hit
})()`

/** what is actually stored, per page, per stroke: bbox, width, point count */
const MODEL = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const getAll = (store) => new Promise((res) => { const r = db.transaction(store, 'readonly').objectStore(store).getAll(); r.onsuccess = () => res(r.result) })
  const get = (store, key) => new Promise((res) => { const r = db.transaction(store, 'readonly').objectStore(store).get(key); r.onsuccess = () => res(r.result) })
  const pages = await getAll('pages')
  const nb = await get('notebooks', nbId)
  const mine = new Map(pages.filter((p) => p.notebookId === nbId).map((p) => [p.id, p]))
  return JSON.stringify((nb?.pageIds || []).map((id) => {
    const p = mine.get(id)
    return (p?.strokes || []).map((s) => {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const pt of s.points) {
        minX = Math.min(minX, pt.x)
        minY = Math.min(minY, pt.y)
        maxX = Math.max(maxX, pt.x)
        maxY = Math.max(maxY, pt.y)
      }
      return { id: s.id, width: s.width, minX, minY, maxX, maxY, n: s.points.length }
    })
  }))
})()`

const strokeBox = (s) => ({
  minX: s.minX - s.width / 2 - 1,
  minY: s.minY - s.width / 2 - 1,
  maxX: s.maxX + s.width / 2 + 1,
  maxY: s.maxY + s.width / 2 + 1,
})
const unionBox = (list) =>
  list.reduce(
    (a, b) => ({ minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }),
    { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
  )
const fmt = (b) => `${Math.round(b.minX)},${Math.round(b.minY)} ${Math.round(b.maxX - b.minX)}x${Math.round(b.maxY - b.minY)}`

async function stroke(cdp, x0, y0, x1, y1, steps = 14) {
  const a = JSON.parse(await cdp.eval(SCREEN(x0, y0)))
  const b = JSON.parse(await cdp.eval(SCREEN(x1, y1)))
  await cdp.pen('mousePressed', a.x, a.y, 0.7)
  for (let i = 1; i <= steps; i++) {
    await cdp.pen('mouseMoved', a.x + ((b.x - a.x) * i) / steps, a.y + ((b.y - a.y) * i) / steps, 0.7)
    await sleep(10)
  }
  await cdp.pen('mouseReleased', b.x, b.y, 0)
  await sleep(300)
}

/** a mouse drag along an explicit path (a straight line for boxes, an arc for rotation) */
async function dragPath(cdp, pts) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pts[0].x, y: pts[0].y, button: 'left', buttons: 1, clickCount: 1 })
  for (const p of pts.slice(1)) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 })
    await sleep(16)
  }
  const last = pts[pts.length - 1]
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: last.x, y: last.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(500)
}

const line = (a, b, steps = 12) => Array.from({ length: steps + 1 }, (_, i) => ({ x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps }))
/** a closed loop around a box of points: the lasso the select tool traces. */
const loop = (x0, y0, x1, y1, steps = 10) => {
  const pts = []
  const corner = (cx, cy, a0, a1) => {
    for (let i = 0; i <= steps; i++) {
      const a = a0 + ((a1 - a0) * i) / steps
      pts.push({ x: cx + Math.cos(a) * 26, y: cy + Math.sin(a) * 26 })
    }
  }
  corner(x1, y0, -Math.PI / 2, 0)
  corner(x1, y1, 0, Math.PI / 2)
  corner(x0, y1, Math.PI / 2, Math.PI)
  corner(x0, y0, Math.PI, Math.PI * 1.5)
  return pts
}
const arc = (c, r, a0, a1, steps = 14) =>
  Array.from({ length: steps + 1 }, (_, i) => {
    const a = a0 + ((a1 - a0) * i) / steps
    return { x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) }
  })

async function key(cdp, k, code, mods = 0, vk = 0) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, modifiers: mods, windowsVirtualKeyCode: vk })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, modifiers: mods, windowsVirtualKeyCode: vk })
  await sleep(400)
}

/* -------------------------------- harness -------------------------------- */

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1600)

await cdp.clickText('^New notebook|New notebook')
await cdp.clickText('Create notebook')
await sleep(1200)
const inEditor = await cdp.eval(`!!document.querySelector('.page-view')`)
check('a fresh notebook opens on a page', inEditor)

// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(600)

// three strokes: two for the selection, one well below it that must never be touched
await stroke(cdp, 140, 160, 460, 200)
await stroke(cdp, 140, 250, 460, 270)
await stroke(cdp, 140, 700, 460, 730)
await sleep(900)
const drawn = await cdp.eval(MODEL).then(JSON.parse)
check('the pen left three strokes on the page', drawn[0].length === 3, `${drawn[0].length} strokes`)

/* ------------------------------ 1. the box ------------------------------ */

await cdp.clickExpr(`document.querySelector('button[title^="Select"]')`)
const origin = JSON.parse(await cdp.eval(SCREEN(0, 0)))
const o = origin.z
// a lasso drawn around the top two strokes only — the loop is freehand, not a box
await dragPath(cdp, loop(origin.x + 100 * o, origin.y + 120 * o, origin.x + 500 * o, origin.y + 320 * o))
const selText = await cdp.eval(`document.querySelector('.sel-actions')?.textContent || ''`)
check('a lasso selects the strokes it passes over', /2 strokes selected/.test(selText), selText.trim())

const before = JSON.parse(await cdp.eval(MODEL))
const box0 = unionBox(before[0].slice(0, 2).map(strokeBox))
const seGrip = { x: origin.x + (box0.maxX + 6 / o) * o, y: origin.y + (box0.maxY + 6 / o) * o }
const rotGrip = { x: origin.x + ((box0.minX + box0.maxX) / 2) * o, y: origin.y + box0.minY * o - 26 }
const seInk = await cdp.eval(ACCENT_AT(box0.maxX + 6 / o, box0.maxY + 6 / o, 7))
const rotInk = await cdp.eval(ACCENT_AT((box0.minX + box0.maxX) / 2, box0.minY - 26 / o, 9))
check('the box carries a grip on each corner', seInk > 8, `${seInk} accent px at the bottom-right grip`)
check('the box carries a rotate stem above it', rotInk > 8, `${rotInk} accent px at the rotate grip`)
await cdp.shot('20-selection-box')

/* ------------------------------- 2. resize ------------------------------- */

await dragPath(cdp, line(seGrip, { x: seGrip.x + 120, y: seGrip.y + 90 }))
const grown = JSON.parse(await cdp.eval(MODEL))
const box1 = unionBox(grown[0].slice(0, 2).map(strokeBox))
const boxC = unionBox([grown[0][2]].map(strokeBox))
const boxC0 = unionBox([before[0][2]].map(strokeBox))
const wRatio = (box1.maxX - box1.minX) / (box0.maxX - box0.minX)
const hRatio = (box1.maxY - box1.minY) / (box0.maxY - box0.minY)
check('dragging a corner grip enlarges the selection', wRatio > 1.25 && hRatio > 1.25, `${fmt(box0)} -> ${fmt(box1)} (x${wRatio.toFixed(2)} y${hRatio.toFixed(2)})`)
check('resized ink keeps its proportions with a thicker nib', grown[0][0].width > before[0][0].width * 1.2, `width ${before[0][0].width.toFixed(2)} -> ${grown[0][0].width.toFixed(2)}`)
const grewX = box1.maxX - box1.minX - (box0.maxX - box0.minX)
const grewY = box1.maxY - box1.minY - (box0.maxY - box0.minY)
check(
  'the side the grip was not on barely moves',
  Math.abs(box1.minX - box0.minX) < grewX * 0.15 && Math.abs(box1.minY - box0.minY) < grewY * 0.15,
  `pivot edge drifted ${Math.round(box1.minX - box0.minX)},${Math.round(box1.minY - box0.minY)} of ${Math.round(grewX)}x${Math.round(grewY)} growth`,
)
check('ink outside the selection is untouched', fmt(boxC) === fmt(boxC0), fmt(boxC))
await cdp.shot('21-resized')

await cdp.clickText('Undo \\(Ctrl\\+Z\\)')
await sleep(700)
const undone = JSON.parse(await cdp.eval(MODEL))
const box2 = unionBox(undone[0].slice(0, 2).map(strokeBox))
check(
  'a resize is one undo',
  fmt(box2) === fmt(box0) && Math.abs(undone[0][0].width - before[0][0].width) < 0.01,
  `${fmt(box2)} width ${undone[0][0].width.toFixed(2)}`,
)

/* ------------------------------- 3. rotate ------------------------------- */

const cCentre = { x: origin.x + ((box0.minX + box0.maxX) / 2) * o, y: origin.y + ((box0.minY + box0.maxY) / 2) * o }
const rScreen = Math.hypot(rotGrip.x - cCentre.x, rotGrip.y - cCentre.y)
await dragPath(cdp, arc(cCentre, rScreen, -Math.PI / 2, 0))
const turned = JSON.parse(await cdp.eval(MODEL))
const box3 = unionBox(turned[0].slice(0, 2).map(strokeBox))
const w0 = box0.maxX - box0.minX
const h0 = box0.maxY - box0.minY
check(
  'dragging the stem turns the selection a quarter turn',
  Math.abs((box3.maxX - box3.minX) - h0) < 6 && Math.abs((box3.maxY - box3.minY) - w0) < 6,
  `${fmt(box0)} -> ${fmt(box3)}`,
)
check('a rotation keeps the nib width', Math.abs(turned[0][0].width - before[0][0].width) < 0.01, `${turned[0][0].width.toFixed(2)}`)
await cdp.shot('22-rotated')

await key(cdp, 'z', 'KeyZ', 2, 90)
await sleep(600)
const back = JSON.parse(await cdp.eval(MODEL))
const box4 = unionBox(back[0].slice(0, 2).map(strokeBox))
check('a rotation is one undo', fmt(box4) === fmt(box0), `${fmt(box4)}`)

/* ---------------------------- 4. copy and paste --------------------------- */

await key(cdp, 'c', 'KeyC', 2, 67)
const copyToast = await cdp.eval(`document.querySelector('.toast')?.textContent || ''`)
check('Ctrl+C copies the selection', /copied 2 strokes/i.test(copyToast), copyToast.trim())

await key(cdp, 'v', 'KeyV', 2, 86)
await sleep(700)
const pasted = JSON.parse(await cdp.eval(MODEL))
const copyBox = unionBox(pasted[0].slice(3).map(strokeBox))
const keptAB = unionBox(pasted[0].slice(0, 2).map(strokeBox))
const keptC = unionBox([pasted[0][2]].map(strokeBox))
check('Ctrl+V pastes a copy beside the original', pasted[0].length === 5, `${pasted[0].length} strokes`)
check(
  'the copy lands just off the original, so it is visible',
  Math.abs(copyBox.minX - box0.minX - 16) < 3 && Math.abs(copyBox.minY - box0.minY - 16) < 3,
  `offset ${Math.round(copyBox.minX - box0.minX)},${Math.round(copyBox.minY - box0.minY)}`,
)
check(
  'pasting leaves the ink it copied from alone',
  fmt(keptAB) === fmt(box0) && fmt(keptC) === fmt(boxC0),
  `${fmt(keptAB)} · ${fmt(keptC)}`,
)
await cdp.clickText('Undo \\(Ctrl\\+Z\\)')
await sleep(700)
const afterPasteUndo = JSON.parse(await cdp.eval(MODEL))
check('a paste is one undo', afterPasteUndo[0].length === 3, `${afterPasteUndo[0].length} strokes left`)

/* ----------------------------- 5. cut to a page --------------------------- */

await dragPath(cdp, loop(origin.x + 100 * o, origin.y + 120 * o, origin.x + 500 * o, origin.y + 320 * o))
await key(cdp, 'x', 'KeyX', 2, 88)
await sleep(700)
const cut = JSON.parse(await cdp.eval(MODEL))
const hint = await cdp.eval(`document.querySelector('.sel-actions')?.textContent || ''`)
const cutBox = unionBox(cut[0].map(strokeBox))
check('Ctrl+X lifts the strokes off the page', cut[0].length === 1, `${cut[0].length} strokes left`)
check('the clipboard is announced', /2 strokes on the clipboard/.test(hint), hint.trim())
check('the strokes left behind are the ones that were not selected', fmt(cutBox) === fmt(boxC0), fmt(cutBox))

await cdp.clickExpr(`document.querySelector('.page-nav .nav-btn.add')`)
await sleep(900)
const onNewPage = await cdp.eval(`document.querySelector('.page-label')?.textContent?.trim() || ''`)
check('a new page is where the pasted ink goes', onNewPage === '2 / 2', `"${onNewPage}"`)

await cdp.clickExpr(`[...document.querySelectorAll('.sel-actions .pill-btn')].find((b) => b.textContent.trim() === 'Paste')`)
await sleep(1100)
const moved = JSON.parse(await cdp.eval(MODEL))
const movedBox = unionBox(moved[1].map(strokeBox))
check('the paste lands on the new page', moved[1].length === 2 && moved[0].length === 1, `${moved[0].length} + ${moved[1].length} strokes`)
check(
  'it keeps the coordinates it was cut from',
  fmt(movedBox) === fmt(box0),
  `${fmt(box0)} -> ${fmt(movedBox)}`,
)
await cdp.shot('23-pasted-on-another-page')

await cdp.clickText('Undo \\(Ctrl\\+Z\\)')
await sleep(700)
const movedUndo = JSON.parse(await cdp.eval(MODEL))
check('a cut-and-paste is one undo on the page it landed on', movedUndo[1].length === 0, `${movedUndo[1].length} strokes on page 2`)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
