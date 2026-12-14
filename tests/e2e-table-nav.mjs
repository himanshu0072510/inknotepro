// Tablet navigation & gesture e2e: scroll to turn pages, fingers vs stylus, zoom stability.
//
// Four things a table+touch user expects, all of which used to be missing or wrong:
//   * scrolling (wheel, trackpad, finger swipe, two-finger swipe) moves through the document —
//     no reaching for the next-page button, and a scroll that runs out of page turns the page
//   * the stylus owns the page while it writes, but two fingertips moving on purpose still
//     zoom: writing never stops a deliberate pinch, and a knuckle rest never kills a stroke
//   * a pinch keeps the page still: the point under the fingers does not wander as they drift
//   * cursive writing is never mistaken for a scribble-to-erase
//
// Runs at Xiaomi Pad 8 class geometry (1440×900, DPR 2.5, stylus + touch).
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
/** emulated device pixel ratio: CDP wheel deltas are device px and arrive divided by it */
const DPR = 2.5
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
  /** Wheel with deltas in CSS px (what the app sees); CDP wants device px. */
  async wheel(x, y, deltaY, deltaX = 0) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: deltaX * DPR, deltaY: deltaY * DPR, pointerType: 'mouse' })
  }
  async pen(type, x, y, force = 0.5) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`)) }
  async clickText(re) {
    const b = await this.box(`[...document.querySelectorAll('button')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('button not found: ' + re)
    await this.click(b.x, b.y)
    await sleep(220)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

/* --------------------------------- probes --------------------------------- */

const LABEL = `document.querySelector('.page-label')?.textContent?.trim() || ''`
const TOAST = `document.querySelector('.toast')?.textContent || ''`
const TRANSFORM = `(() => {
  const el = document.querySelector('.page-transform')
  const m = /translate\\(([-\\d.]+)px, ([-\\d.]+)px\\) scale\\(([\\d.]+)\\)/.exec(el.style.transform)
  const r = document.querySelector('.stage').getBoundingClientRect()
  return JSON.stringify({ tx: +m[1], ty: +m[2], s: +m[3], left: r.left, top: r.top, w: r.width, h: r.height })
})()`
const PAGE_FITS = `(() => {
  const c = document.querySelector('.page-view canvas[data-layer="ink"]')
  const r = document.querySelector('.stage').getBoundingClientRect()
  const m = /scale\\(([\\d.]+)\\)/.exec(document.querySelector('.page-transform').style.transform)
  return JSON.stringify({ fitsV: parseFloat(c.style.height) * parseFloat(m[1]) <= r.height - 4,
    pageH: parseFloat(c.style.height), zoom: parseFloat(m[1]), stageH: r.height })
})()`
const STROKES = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)

/** Draw with the stylus, interpolating between control points like a real digitizer. */
async function penStroke(cdp, pts, stepMs = 8) {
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

/** Synthesise a stylus press-and-hold plus two moving touch contacts (width in CSS px). */
async function penDownWithTouches(cdp, penAt, a0, a1, b0, b1) {
  await cdp.pen('mousePressed', penAt.x, penAt.y)
  for (let i = 1; i <= 4; i++) { await cdp.pen('mouseMoved', penAt.x + i * 6, penAt.y + i * 2); await sleep(8) }
  await cdp.eval(`(() => {
    if (!window.__spc) { window.__spc = 1; Element.prototype.setPointerCapture = function () {} }
    const el = document.querySelector('.page-view')
    const mk = (type, id, x, y, w) => new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 92, bubbles: true, cancelable: true, clientX: x, clientY: y, width: w, height: w, pressure: 0.5, buttons: 1 })
    el.dispatchEvent(mk('pointerdown', 92, ${a0.x}, ${a0.y}, 8))
    el.dispatchEvent(mk('pointerdown', 93, ${b0.x}, ${b0.y}, 8))
    return true
  })()`)
  const steps = 8
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    const ax = a0.x + (a1.x - a0.x) * t
    const ay = a0.y + (a1.y - a0.y) * t
    const bx = b0.x + (b1.x - b0.x) * t
    const by = b0.y + (b1.y - b0.y) * t
    await cdp.eval(`(() => {
      const el = document.querySelector('.page-view')
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 92, pointerType: 'touch', isPrimary: true, bubbles: true, clientX: ${ax}, clientY: ${ay}, width: 8, height: 8, pressure: 0.5, buttons: 1 }))
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 93, pointerType: 'touch', isPrimary: false, bubbles: true, clientX: ${bx}, clientY: ${by}, width: 8, height: 8, pressure: 0.5, buttons: 1 }))
      return true
    })()`)
    await sleep(16)
  }
  await sleep(160)
}

async function liftTouches(cdp, at) {
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    for (const id of [92, 93]) el.dispatchEvent(new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', isPrimary: id === 92, bubbles: true, clientX: ${at.x}, clientY: ${at.y} }))
    return true
  })()`)
  await sleep(200)
}

/* --------------------------------- harness -------------------------------- */

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
// a fresh tab is not always the focused one in a long-lived browser: without this the
// page produces no frames, so requestAnimationFrame-driven paths and screenshots stall
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: DPR, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } })
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 10 })
await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: false }).catch(() => {})
await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 15; 25091RP04C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36' })
await sleep(1800)

// fresh notebook with three pages, sitting on page 1
try {
  await cdp.clickText('New Notebook')
} catch {
  /* modal already open */
}
await sleep(400)
try {
  await cdp.clickText('Create notebook')
} catch {
  const b = await cdp.box(`document.querySelector('.pill-btn.primary')`)
  await cdp.click(b.x, b.y)
}
await sleep(1800)
await cdp.clickText('Add page')
await cdp.clickText('Add page')
await sleep(900)
// "Add page" leaves you on the page it added: walk back to the first page
await cdp.clickText('Previous page')
await cdp.clickText('Previous page')
await sleep(500)
const stage = JSON.parse(await cdp.eval(TRANSFORM))
const wx = stage.left + stage.w * 0.4
const wy = stage.top + stage.h * 0.45
const label0 = await cdp.eval(LABEL)
check('three-page notebook open on page 1', label0 === '1 / 3' && !!(await cdp.eval(`!!document.querySelector('.stage')`)), `"${label0}"`)

// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(700)

/* ----------------------------- 1. scroll paging ---------------------------- */

await cdp.wheel(wx, wy, 130)
await sleep(60)
const turnClass = await cdp.eval(`document.querySelector('.page-shadow')?.className || ''`)
await sleep(400)
const label1 = await cdp.eval(LABEL)
check('wheel down turns to the next page', label1 === '2 / 3', `"${label0}" → "${label1}"`)
check('page turn is animated, not a jump', /turn-next/.test(turnClass), turnClass)
await cdp.shot('60-scroll-next')

const labelBeforeUp = await cdp.eval(LABEL)
await cdp.wheel(wx, wy, -130)
await sleep(500)
const labelUp = await cdp.eval(LABEL)
check('wheel up turns back', labelUp === '1 / 3', `"${labelBeforeUp}" → "${labelUp}"`)

// a trackpad sends many small deltas: they must add up to exactly one flip
for (let i = 0; i < 4; i++) { await cdp.wheel(wx, wy, 40); await sleep(30) }
await sleep(450)
const label2 = await cdp.eval(LABEL)
check('slow trackpad deltas accumulate into one turn', label2 === '2 / 3', `"${label2}"`)

// one small nudge, then another after the gesture idle gap: still no turn
await cdp.wheel(wx, wy, 30)
await sleep(60)
await cdp.wheel(wx, wy, 30)
await sleep(500)
const label3 = await cdp.eval(LABEL)
check('scattered small nudges do not turn pages', label3 === label2, `"${label3}"`)

// last page: scrolling on is refused, with feedback (walk to the last page with the nav button)
await cdp.clickText('Next page')
await sleep(400)
const label4 = await cdp.eval(LABEL)
await cdp.wheel(wx, wy, 150)
await sleep(300)
const toastEdge = await cdp.eval(TOAST)
check(
  'past the last page the scroll is refused',
  (await cdp.eval(LABEL)) === label4 && /last page/i.test(toastEdge),
  `"${label4}" | ${toastEdge}`,
)

/* ------------------------- 2. zoomed in: pan, then turn -------------------- */

await cdp.wheel(wx, wy, -130)
await sleep(450) // back to page 2
let fits = JSON.parse(await cdp.eval(PAGE_FITS))
// zoom until the page is comfortably taller than the stage: one 140px wheel then has room to
// pan the page before it can reach the bottom edge and turn
for (let i = 0; i < 6 && fits.pageH * fits.zoom < fits.stageH + 300; i++) {
  await cdp.clickText('Zoom in \\(\\+\\)')
  await sleep(350)
  fits = JSON.parse(await cdp.eval(PAGE_FITS))
}
check('zoomed in past the viewport', !fits.fitsV, `page ${Math.round(fits.pageH * fits.zoom)}px in ${Math.round(fits.stageH)}px`)
const labelBeforePan = await cdp.eval(LABEL)
const tBefore = JSON.parse(await cdp.eval(TRANSFORM))
await cdp.wheel(wx, wy, 140)
await sleep(300)
const tAfter = JSON.parse(await cdp.eval(TRANSFORM))
const labelAfterPan = await cdp.eval(LABEL)
check(
  'zoomed in, a wheel scroll pans the page instead of turning',
  labelAfterPan === labelBeforePan && tAfter.ty < tBefore.ty - 40,
  `label "${labelBeforePan}"→"${labelAfterPan}", ty ${tBefore.ty.toFixed(0)}→${tAfter.ty.toFixed(0)}`,
)
await cdp.shot('61-scroll-pan')

// keep scrolling: with the page at its bottom edge, further scrolling turns the page.
// Stop at the flip itself: any further wheel events scroll the *new* page, which is correct
// but would hide where the new page started.
let labelFlip = labelBeforePan
for (let i = 0; i < 8 && labelFlip === labelBeforePan; i++) {
  await cdp.wheel(wx, wy, 300)
  await sleep(60)
  labelFlip = await cdp.eval(LABEL)
}
await sleep(400)
const tFlip = JSON.parse(await cdp.eval(TRANSFORM))
check('scrolling past the bottom edge turns the page', labelFlip !== labelBeforePan, `"${labelBeforePan}" → "${labelFlip}"`)
check('the new page starts at its top edge', Math.abs(tFlip.ty) < 2, `ty=${tFlip.ty.toFixed(2)}`)

/* --------------------- 3. finger and two-finger swiping ------------------- */

await cdp.clickText('Fit to screen')
await sleep(400)
const tSwipe0 = JSON.parse(await cdp.eval(TRANSFORM))
const labelSwipe0 = await cdp.eval(LABEL)
const swipeX = stage.left + stage.w * 0.42
const swipeY = stage.top + stage.h * 0.35
const tp = (x, y, id) => ({ x, y, id, force: 0.5 })
await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tp(swipeX, swipeY, 1), tp(swipeX + 120, swipeY + 30, 2)] })
for (let i = 1; i <= 6; i++) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [tp(swipeX, swipeY + i * 26, 1), tp(swipeX + 120, swipeY + 30 + i * 26, 2)] })
  await sleep(16)
}
await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
await sleep(500)
const labelSwipe1 = await cdp.eval(LABEL)
const tSwipe1 = JSON.parse(await cdp.eval(TRANSFORM))
const pageNo = (l) => Number((l || '0').split('/')[0].trim())
check(
  'two-finger swipe down turns back exactly one page',
  pageNo(labelSwipe1) === pageNo(labelSwipe0) - 1,
  `"${labelSwipe0}" → "${labelSwipe1}"`,
)
check('a fitted page does not pan while swiping', Math.abs(tSwipe1.tx - tSwipe0.tx) < 1 && Math.abs(tSwipe1.ty - tSwipe0.ty) < 1, `ty ${tSwipe0.ty.toFixed(1)}→${tSwipe1.ty.toFixed(1)}`)
await cdp.shot('62-two-finger-swipe')

// with finger drawing off a single finger scrolls (pen users navigate without the pen)
await cdp.clickText('Finger drawing')
await sleep(250)
const labelFinger0 = await cdp.eval(LABEL)
await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tp(swipeX, swipeY + 120, 1)] })
for (let i = 1; i <= 6; i++) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [tp(swipeX, swipeY + 120 - i * 26, 1)] })
  await sleep(16)
}
await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
await sleep(500)
const labelFinger1 = await cdp.eval(LABEL)
check(
  'one-finger swipe up scrolls forward in pen-only mode',
  pageNo(labelFinger1) === pageNo(labelFinger0) + 1,
  `"${labelFinger0}" → "${labelFinger1}"`,
)
await cdp.clickText('Finger drawing')
await sleep(250)

/* -------------------------- 4. pinch with the stylus ---------------------- */

const strokes0 = await cdp.eval(STROKES)
const zoom0 = JSON.parse(await cdp.eval(TRANSFORM)).s
const pAt = { x: stage.left + stage.w * 0.3, y: stage.top + stage.h * 0.55 }
await penDownWithTouches(
  cdp,
  pAt,
  { x: stage.left + stage.w * 0.55, y: stage.top + stage.h * 0.5 },
  { x: stage.left + stage.w * 0.44, y: stage.top + stage.h * 0.5 },
  { x: stage.left + stage.w * 0.63, y: stage.top + stage.h * 0.5 },
  { x: stage.left + stage.w * 0.78, y: stage.top + stage.h * 0.5 },
)
const zoom1 = JSON.parse(await cdp.eval(TRANSFORM)).s
const strokesMid = await cdp.eval(STROKES)
await liftTouches(cdp, { x: stage.left + stage.w * 0.44, y: stage.top + stage.h * 0.5 })
await cdp.pen('mouseReleased', pAt.x + 24, pAt.y + 8)
await sleep(600)
const strokes1 = await cdp.eval(STROKES)
check('fingers zoom while the stylus rests on the page', zoom1 > zoom0 * 1.15, `${zoom0.toFixed(2)}× → ${zoom1.toFixed(2)}×`)
check('taking over abandons the pen stroke (no stray ink)', strokes1 === strokes0, `${strokes0} → ${strokes1} strokes`)
await cdp.shot('63-pinch-with-pen')

// a knuckle rest that does not move must still leave the stroke alone
const restAt = { x: stage.left + stage.w * 0.25, y: stage.top + stage.h * 0.7 }
const zoomBeforeRest = JSON.parse(await cdp.eval(TRANSFORM)).s
const strokesBeforeRest = await cdp.eval(STROKES)
await cdp.pen('mousePressed', restAt.x, restAt.y)
for (let i = 1; i <= 10; i++) { await cdp.pen('mouseMoved', restAt.x + i * 8, restAt.y + i * 3); await sleep(9) }
await cdp.eval(`(() => {
  const el = document.querySelector('.page-view')
  const mk = (type, id, x, y) => new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 92, bubbles: true, cancelable: true, clientX: x, clientY: y, width: 8, height: 8, pressure: 0.5, buttons: 1 })
  el.dispatchEvent(mk('pointerdown', 92, ${restAt.x - 60}, ${restAt.y + 40}))
  el.dispatchEvent(mk('pointerdown', 93, ${restAt.x + 70}, ${restAt.y + 50}))
  return true
})()`)
await sleep(140)
for (let i = 10; i <= 18; i++) { await cdp.pen('mouseMoved', restAt.x + i * 8, restAt.y + i * 3); await sleep(9) }
await cdp.pen('mouseReleased', restAt.x + 144, restAt.y + 54)
await liftTouches(cdp, { x: restAt.x, y: restAt.y })
await sleep(700)
const zoomAfterRest = JSON.parse(await cdp.eval(TRANSFORM)).s
const strokesAfterRest = await cdp.eval(STROKES)
check('a stationary knuckle rest neither zooms nor aborts the stroke', Math.abs(zoomAfterRest - zoomBeforeRest) < 1e-6 && strokesAfterRest === strokesBeforeRest + 1, `zoom ${zoomBeforeRest.toFixed(2)}→${zoomAfterRest.toFixed(2)}, strokes ${strokesBeforeRest}→${strokesAfterRest}`)

/* -------------------- 5. a pinch keeps the page still --------------------- */

await cdp.clickText('Fit to screen')
await sleep(500)
const cx = stage.left + stage.w * 0.5
const cy = stage.top + stage.h * 0.5
const t0 = JSON.parse(await cdp.eval(TRANSFORM))
// content (page units) under the point the fingers started on
const u0 = { x: (cx - t0.left - t0.tx) / t0.s, y: (cy - t0.top - t0.ty) / t0.s }
await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tp(cx - 70, cy, 1), tp(cx + 70, cy, 2)] })
for (let i = 1; i <= 10; i++) {
  // spread (a zoom) while the whole hand drifts: the page must not follow the drift
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [tp(cx - 70 - i * 9 + i * 7, cy + i * 5, 1), tp(cx + 70 + i * 9 + i * 7, cy + i * 5, 2)] })
  await sleep(16)
}
await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
await sleep(700)
const t1 = JSON.parse(await cdp.eval(TRANSFORM))
const u1 = { x: (cx - t1.left - t1.tx) / t1.s, y: (cy - t1.top - t1.ty) / t1.s }
const drift = dist(u0, u1)
check('pinch zooms', t1.s > t0.s * 1.2, `${t0.s.toFixed(2)}× → ${t1.s.toFixed(2)}×`)
check('the page stays still under the fingers while zooming', drift < 8, `${drift.toFixed(1)} page px of drift`)
await cdp.shot('64-pinch-stable')

/* --------------------- 6. cursive is never a scribble --------------------- */

const unit = await cdp.eval(`(async () => {
  const mod = await import('/src/ink/gestures.ts?t=' + Date.now())
  const P = (x, y) => ({ x, y, w: 1 })
  const dense = (pts, step = 6) => {
    const out = [pts[0]]
    let carry = 0
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i]
      const d = Math.hypot(b.x - a.x, b.y - a.y)
      let t = carry + step
      while (t < d) { out.push(P(a.x + (b.x - a.x) * (t / d), a.y + (b.y - a.y) * (t / d))); t += step }
      carry = t - d
      out.push(pts[i])
    }
    return out
  }
  const out = {}
  { const pts = []; for (let k = 0; k < 7; k++) for (let i = 0; i <= 6; i++) { const t = i / 6; pts.push(P(k * 14 + t * 14, -19 * Math.sin(t * Math.PI))) } out.archWord = dense(pts) }
  { const pts = []; let x = 0; for (let k = 0; k < 6; k++) { for (const [dx, y] of [[0, 0], [8, -2], [11, -18], [3, -24], [0, -12], [5, 2], [20, 0]]) pts.push(P(x + dx, y)); x += 20 } out.loopWord = dense(pts) }
  { const pts = []; for (let k = 0; k < 5; k++) { pts.push(P(k * 20, 0), P(k * 20 + 5, 22), P(k * 20 + 10, 0), P(k * 20 + 15, 22), P(k * 20 + 20, 0)) } out.cursiveW = dense(pts) }
  { const pts = []; for (let k = 0; k < 6; k++) { pts.push(P(k * 26, 0), P(k * 26 + 18, -6), P(k * 26 + 24, -34), P(k * 26 + 8, -40), P(k * 26 + 4, -20), P(k * 26 + 12, 0)) } out.cursiveTall = dense(pts) }
  { const pts = []; for (let i = 0; i < 22; i++) pts.push(P(i * 3, (i % 2 ? 14 : -14) + Math.sin(i) * 2)); out.tightZig = dense(pts) }
  { const pts = []; for (let i = 0; i < 60; i++) pts.push(P(i * 6, Math.sin(i / 3) * 20)); out.wave = dense(pts) }
  { const zig = []; for (let i = 0; i < 9; i++) zig.push(P(i * 14, (i % 2 ? 16 : -16))); out.zigzag = dense(zig.slice(0, 8).concat([P(7, 0), P(60, 0)])) }
  { const pts = []; const sweep = (y0, y1, dir) => { for (let i = 0; i <= 12; i++) { const t = i / 12; pts.push(P(dir > 0 ? t * 150 : 150 - t * 150, y0 + (y1 - y0) * t + Math.sin(i * 2.1) * 7)) } }; sweep(0, 10, 1); sweep(10, 2, -1); sweep(2, 12, 1); out.scratch3 = dense(pts) }
  { const pts = []; for (let i = 0; i <= 30; i++) pts.push(P(i * 6, Math.sin(i) * 2)); out.underline = dense(pts) }
  const res = {}
  for (const [k, v] of Object.entries(out)) res[k] = mod.isScribble(v)
  return JSON.stringify(res)
})()`)
const unitRes = JSON.parse(unit)
const cursiveSamples = ['archWord', 'loopWord', 'cursiveW', 'cursiveTall', 'tightZig', 'wave', 'underline']
const scratchSamples = ['zigzag', 'scratch3']
const cursiveSafe = cursiveSamples.every((k) => unitRes[k] === false)
const scratchFound = scratchSamples.every((k) => unitRes[k] === true)
check('no cursive shape is classified as a scribble', cursiveSafe, JSON.stringify(unitRes))
check('both scratch styles are still recognised', scratchFound, scratchSamples.map((k) => `${k}=${unitRes[k]}`).join(' '))

// end to end: write a cursive word across a committed line — nothing may be erased
const lineY = stage.top + stage.h * 0.62
const lineX = stage.left + stage.w * 0.28
const beforeCursive = await cdp.eval(STROKES)
await penStroke(cdp, [{ x: lineX, y: lineY }, { x: lineX + 240, y: lineY + 6 }])
const afterLine = await cdp.eval(STROKES)
const wordPts = []
for (let k = 0; k < 7; k++) for (let i = 0; i <= 6; i++) { const t = i / 6; wordPts.push({ x: lineX + 10 + k * 32 + t * 32, y: lineY + 4 - 34 * Math.sin(t * Math.PI) }) }
await penStroke(cdp, wordPts, 6)
const afterCursive = await cdp.eval(STROKES)
const cursiveToast = await cdp.eval(TOAST)
check(
  'cursive written over ink is kept, not erased',
  afterLine === beforeCursive + 1 && afterCursive === afterLine + 1 && !/scribble/i.test(cursiveToast),
  `${beforeCursive} → ${afterLine} → ${afterCursive} strokes | ${cursiveToast}`,
)
await cdp.shot('65-cursive-safe')

// and a real scratch over ink still erases
const zig = []
for (let i = 0; i < 9; i++) zig.push({ x: lineX + i * 28, y: lineY + (i % 2 ? 20 : -20) })
zig.push({ x: lineX + 14, y: lineY }, { x: lineX + 120, y: lineY })
await penStroke(cdp, zig)
const afterScratch = await cdp.eval(STROKES)
const scratchToast = await cdp.eval(TOAST)
check('a scratch over ink still erases', afterScratch < afterCursive, `${afterCursive} → ${afterScratch} strokes | ${scratchToast}`)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
