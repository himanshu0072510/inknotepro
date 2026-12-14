// Tablet ergonomics e2e: undo without a keyboard, the stylus side button, hover, nib presets.
//
// A tablet has no Ctrl+Z and the toolbar is a reach away, so the surface has to carry more:
//   * two fingertips tapping undo, three redo — and a tap that travels (a pinch or a swipe)
//     or that happens while the stylus is writing (a knuckle rest) never undoes anything
//   * the stylus side button erases for as long as it is held, and pressing it while the nib
//     hovers swaps the eraser in and out without a trip to the toolbar
//   * a hovering nib draws a ring where it will land (the tip itself is invisible), which
//     clears when the pen leaves the page
//   * each nib keeps its own colour and width, persisted across sessions
//   * the screen is kept awake while a notebook is open (and released on the way out)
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
  async pen(type, x, y, force = 0.5) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  /** A hovering nib: pointermove with pressure 0 and no button down. */
  async hover(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, pointerType: 'pen', force: 0 })
  }
  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`)) }
  async clickText(re) {
    const b = await this.box(`[...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('control not found: ' + re)
    await this.click(b.x, b.y)
    await sleep(220)
  }
  /** Click whatever expression resolves to (a raw DOM expression, not a CSS selector). */
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('element not found: ' + expr)
    await this.click(b.x, b.y)
    await sleep(220)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

/* --------------------------------- probes --------------------------------- */

const STROKES = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`
/** ink (non-transparent) pixels sitting on the live overlay */
const LIVE_PX = `(() => {
  const c = document.querySelector('.page-view canvas[data-layer="live"]')
  if (!c) return -1
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let n = 0
  for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++
  return n
})()`
const ACTIVE_NIB = `document.querySelector('.nib-name')?.textContent?.trim() || ''`
const ACTIVE_WIDTH = `document.querySelector('.width-btn.active')?.getAttribute('title') || ''`
const ACTIVE_TOOL = `document.querySelector('.tool-btn.active')?.getAttribute('title') || ''`
const PRESETS = `localStorage.getItem('inknote.presets') || ''`

/* -------------------------------- helpers --------------------------------- */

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

const tp = (x, y, id) => ({ x, y, id, force: 0.5, radiusX: 4, radiusY: 4 })

/** Fingertips landing and lifting without travelling: what the app reads as a tap. */
async function tap(cdp, x, y, fingers) {
  const pts = []
  for (let i = 0; i < fingers; i++) pts.push(tp(x + (i - (fingers - 1) / 2) * 90, y + (i % 2) * 36, i + 1))
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts })
  await sleep(70)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  // undo/redo repaint the page, and the page is written on a debounce
  await sleep(900)
}

/** Synthetic touch contacts are unmapped to the browser, so drop capture for them. */
const SPOOF_CAPTURE = `if (!window.__spc) { window.__spc = 1; Element.prototype.setPointerCapture = function () {} }`

/** Stationary fingertips (a knuckle rest) landing while the stylus writes. */
async function knucklesDown(cdp, at) {
  await cdp.eval(`(() => { ${SPOOF_CAPTURE}
    const el = document.querySelector('.page-view')
    const mk = (type, id, x, y) => new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 92, bubbles: true, cancelable: true, clientX: x, clientY: y, width: 8, height: 8, pressure: 0.5, buttons: 1 })
    el.dispatchEvent(mk('pointerdown', 92, ${at.x}, ${at.y}))
    el.dispatchEvent(mk('pointerdown', 93, ${at.x + 120}, ${at.y + 40}))
    return true
  })()`)
  await sleep(120)
}

async function knucklesUp(cdp, at) {
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    for (const id of [92, 93]) el.dispatchEvent(new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', isPrimary: id === 92, bubbles: true, clientX: ${at.x}, clientY: ${at.y} }))
    return true
  })()`)
  await sleep(160)
}

/**
 * A stylus stroke sent as in-page pointer events, so the barrel button can be expressed:
 * `button` 0/5 and the `buttons` bitmask that a held S Pen reports (bit 5 = 32).
 */
async function stylusStroke(cdp, pts, button, buttons) {
  const steps = []
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 4))
    for (let k = 1; k <= n; k++) steps.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n })
  }
  await cdp.eval(`(() => { ${SPOOF_CAPTURE} return true })()`)
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    const mk = (type, x, y, down) => new PointerEvent(type, { pointerId: 77, pointerType: 'pen', isPrimary: true, bubbles: true, cancelable: true, clientX: x, clientY: y, pressure: down ? 0.5 : 0, buttons: down ? ${buttons} : 0, button: down ? ${button} : 0 })
    el.dispatchEvent(mk('pointerdown', ${pts[0].x}, ${pts[0].y}, true))
    return true
  })()`)
  for (const s of steps) {
    await cdp.eval(`(() => {
      const el = document.querySelector('.page-view')
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 77, pointerType: 'pen', isPrimary: true, bubbles: true, clientX: ${s.x}, clientY: ${s.y}, pressure: 0.5, buttons: ${buttons}, button: 0 }))
      return true
    })()`)
    await sleep(10)
  }
  const last = steps.length ? steps[steps.length - 1] : pts[0]
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 77, pointerType: 'pen', isPrimary: true, bubbles: true, clientX: ${last.x}, clientY: ${last.y}, pressure: 0, buttons: 0, button: 0 }))
    return true
  })()`)
  await sleep(700)
}

/** Hover moves are synthetic here: only in-page events can carry a held button bitmask. */
async function stylusHover(cdp, at, buttons) {
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 78, pointerType: 'pen', isPrimary: true, bubbles: true, clientX: ${at.x}, clientY: ${at.y}, pressure: 0, buttons: ${buttons}, button: 0 }))
    return true
  })()`)
  await sleep(250)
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
// The app opens the page filled to the screen; the pointer checks that follow work in page
// coordinates, so take the whole page first (Fit to screen) — before the page's box is read.
await cdp.clickText('Fit to screen')
await sleep(600)
const page = await cdp.box(`document.querySelector('.page-view')`)
/** fractions of the page itself: the page is letterboxed inside the stage */
const px = (f) => page.x - page.w / 2 + page.w * f
const py = (f) => page.y - page.h / 2 + page.h * f
check('one-page notebook open', !!(await cdp.eval(`!!document.querySelector('.page-view')`)), await cdp.eval(`document.querySelector('.page-label')?.textContent || ''`))

/* --------------------------- 1. tap undo and redo -------------------------- */

const sBase = await cdp.eval(STROKES)
await penStroke(cdp, [{ x: px(0.3), y: py(0.35) }, { x: px(0.62), y: py(0.4) }])
const sDrawn = await cdp.eval(STROKES)
check('stylus stroke committed', sDrawn === sBase + 1, `${sBase} → ${sDrawn} strokes`)

await tap(cdp, px(0.5), py(0.7), 2)
const sUndone = await cdp.eval(STROKES)
check('two-finger tap undoes the last stroke', sUndone === sBase, `${sDrawn} → ${sUndone} strokes`)

await tap(cdp, px(0.5), py(0.7), 3)
const sRedone = await cdp.eval(STROKES)
check('three-finger tap redoes it', sRedone === sDrawn, `${sUndone} → ${sRedone} strokes`)
await cdp.shot('70-tap-undo')

/* the setting turns it off: a tablet may want the tap for something else later */
await cdp.clickText('Pen gestures')
await cdp.clickExpr(`[...document.querySelectorAll('.popover label')].find((l) => /Two-finger/.test(l.textContent))?.querySelector('input')`)
await cdp.clickText('Pen gestures')
const gesturesOff = await cdp.eval(`document.querySelector('.popover') ? 'open' : 'closed'`)
await tap(cdp, px(0.5), py(0.7), 2)
const sWhileOff = await cdp.eval(STROKES)
check('the tap-undo setting switches it off', sWhileOff === sRedone, `${sRedone} → ${sWhileOff} strokes | popover ${gesturesOff}`)
await cdp.clickText('Pen gestures')
await cdp.clickExpr(`[...document.querySelectorAll('.popover label')].find((l) => /Two-finger/.test(l.textContent))?.querySelector('input')`)
await cdp.clickText('Pen gestures')
await tap(cdp, px(0.5), py(0.7), 2)
const sBackOn = await cdp.eval(STROKES)
check('and switches it back on', sBackOn === sBase, `${sWhileOff} → ${sBackOn} strokes`)

/* ------------------- 2. what must never count as a tap -------------------- */

// a two-finger gesture that travels is a pinch or a swipe, so nothing is undone
await penStroke(cdp, [{ x: px(0.3), y: py(0.35) }, { x: px(0.62), y: py(0.4) }])
const sBeforeTravel = await cdp.eval(STROKES)
await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tp(px(0.4), py(0.6), 1), tp(px(0.6), py(0.6), 2)] })
for (let i = 1; i <= 6; i++) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [tp(px(0.4) + i * 9, py(0.6) + i * 7, 1), tp(px(0.6) + i * 9, py(0.6) + i * 7, 2)] })
  await sleep(16)
}
await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
await sleep(400)
const sAfterTravel = await cdp.eval(STROKES)
check('a travelling two-finger gesture never undoes', sAfterTravel === sBeforeTravel, `${sBeforeTravel} → ${sAfterTravel} strokes`)

// knuckles resting on the page while the stylus writes: no undo, and the stroke survives
const penAt = { x: px(0.34), y: py(0.5) }
await cdp.pen('mousePressed', penAt.x, penAt.y)
for (let i = 1; i <= 5; i++) { await cdp.pen('mouseMoved', penAt.x + i * 10, penAt.y + i * 3); await sleep(8) }
const sBeforeKnuckles = await cdp.eval(STROKES)
await knucklesDown(cdp, { x: px(0.2), y: py(0.75) })
for (let i = 6; i <= 12; i++) { await cdp.pen('mouseMoved', penAt.x + i * 10, penAt.y + i * 3); await sleep(8) }
await knucklesUp(cdp, { x: px(0.2), y: py(0.75) })
await cdp.pen('mouseReleased', penAt.x + 120, penAt.y + 36)
await sleep(800)
const sAfterKnuckles = await cdp.eval(STROKES)
check(
  'knuckles tapping while the stylus writes do not undo',
  sAfterKnuckles === sBeforeKnuckles + 1,
  `${sBeforeKnuckles} → ${sAfterKnuckles} strokes (the pen stroke committed)`,
)

/* ------------------------- 3. the stylus side button ----------------------- */

// the eraser's shape is the reader's setting and it is remembered across sessions (and the
// browser profile is shared between suites): the side button is the plain whole-stroke rubber
// with nothing filtered out, so hand the app that eraser before relying on it
await cdp.clickText('Eraser \\(E\\)')
await cdp.clickExpr(`[...document.querySelectorAll('.seg-btn')].find((b) => /Whole stroke/.test(b.textContent))`)
const onlyBox = `document.querySelector('.eraser-option input[type="checkbox"]')`
if (await cdp.eval(`${onlyBox}?.checked === true`)) await cdp.clickExpr(onlyBox)
// the pen button opens the palette of pens; picking one hands the pen over
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(300)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Ballpoint/.test(b.textContent))`)
await sleep(300)

const eY = py(0.28)
const eA = { x: px(0.3), y: eY }
const eB = { x: px(0.58), y: eY + 12 }
await penStroke(cdp, [eA, eB])
const sBeforeErase = await cdp.eval(STROKES)
// nib down with the barrel button held: the app must erase, not ink
await stylusStroke(cdp, [eA, eB], 0, 33)
const sAfterErase = await cdp.eval(STROKES)
check(
  'nib with the barrel button held erases instead of inking',
  sAfterErase === sBeforeErase - 1,
  `${sBeforeErase} → ${sAfterErase} strokes`,
)

// a flipped eraser reports button 5 on the press
const fY = py(0.62)
const fA = { x: px(0.32), y: fY }
const fB = { x: px(0.6), y: fY + 10 }
await penStroke(cdp, [fA, fB])
const sBeforeFlip = await cdp.eval(STROKES)
await stylusStroke(cdp, [fA, fB], 5, 32)
const sAfterFlip = await cdp.eval(STROKES)
check('a flipped eraser tip erases too (button 5)', sAfterFlip === sBeforeFlip - 1, `${sBeforeFlip} → ${sAfterFlip} strokes`)
await cdp.shot('71-side-button')

/* ------------------------ 4. the hovering nib's ring ----------------------- */

await cdp.hover(px(0.45), py(0.45))
const ringPx = await cdp.eval(LIVE_PX)
check('a hovering nib shows a ring where it will land', ringPx > 20, `${ringPx} live px`)
await cdp.shot('72-hover-ring')
await cdp.hover(4, 4)
await sleep(250)
const ringGone = await cdp.eval(LIVE_PX)
check('the ring clears when the nib leaves the page', ringGone === 0, `${ringGone} live px`)

// pressing the side button while hovering swaps the eraser in, and pressing it again swaps back
await stylusHover(cdp, { x: px(0.45), y: py(0.45) }, 32)
const toolErase = await cdp.eval(ACTIVE_TOOL)
await stylusHover(cdp, { x: px(0.48), y: py(0.45) }, 0)
await stylusHover(cdp, { x: px(0.45), y: py(0.45) }, 32)
const toolPen = await cdp.eval(ACTIVE_TOOL)
check(
  'the side button pressed while hovering swaps the eraser in and out',
  /Eraser/.test(toolErase) && /^Pen/.test(toolPen),
  `"${toolErase}" → "${toolPen}"`,
)

/* ------------------------- 5. per-nib colour and width --------------------- */

// the pen in hand is chosen from the palette the pen button opens
const pickPen = async (name) => {
  if (!(await cdp.eval(`!!document.querySelector('.pen-palette')`))) {
    await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
    await sleep(300)
  }
  await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => new RegExp(${JSON.stringify(name)}, 'i').test(b.textContent || ''))`)
  await sleep(250)
}
await pickPen('Brush')
await cdp.clickExpr(`document.querySelector('.width-btn[title="Pen size 4.5"]')`)
const brushWidth = await cdp.eval(ACTIVE_WIDTH)
await pickPen('Ballpoint')
const ballpointOwn = await cdp.eval(ACTIVE_WIDTH)
await cdp.clickExpr(`document.querySelector('.width-btn[title="Pen size 1.2"]')`)
const ballpointSet = await cdp.eval(ACTIVE_WIDTH)
await pickPen('Brush')
const brushAgain = await cdp.eval(ACTIVE_WIDTH)
await pickPen('Ballpoint')
const ballpointAgain = await cdp.eval(ACTIVE_WIDTH)
await pickPen('Brush')
const brushFinal = await cdp.eval(ACTIVE_WIDTH)
check(
  'each nib keeps its own width when switching',
  brushWidth === 'Pen size 4.5' &&
    ballpointOwn !== 'Pen size 4.5' &&
    ballpointSet === 'Pen size 1.2' &&
    brushAgain === 'Pen size 4.5' &&
    ballpointAgain === 'Pen size 1.2' &&
    brushFinal === 'Pen size 4.5',
  `Brush ${brushWidth} → Ballpoint ${ballpointOwn} → set ${ballpointSet} → Brush ${brushAgain} → Ballpoint ${ballpointAgain}`,
)
const presetsEnd = await cdp.eval(PRESETS)
check(
  'nib presets are written to storage',
  /"brush":\s*{[^}]*"width":\s*4\.5/.test(presetsEnd) && /"ballpoint":\s*{[^}]*"width":\s*1\.2/.test(presetsEnd),
  presetsEnd.slice(0, 120),
)

/* ----------------------------- 6. the wake lock ---------------------------- */

// a spy installed before load: headless Chrome may refuse a real screen lock, but the
// attempt (and the release on exit) is what the app is responsible for
await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
  source: `Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
    request: function (type) { (window.__wl = window.__wl || []).push(type); return Promise.resolve({ released: false,
      release: function () { window.__wlRel = (window.__wlRel || 0) + 1; this.released = true; return Promise.resolve() },
      addEventListener: function () {}, removeEventListener: function () {} }) }
  } })`,
})
await cdp.send('Page.reload')
await sleep(2600)
if (!(await cdp.eval(`!!document.querySelector('.page-view')`))) {
  // the reload may have landed in the library: open the notebook again
  await cdp.clickExpr(`document.querySelector('.nb-card')`)
  await sleep(1800)
}
const wl = JSON.parse(await cdp.eval(`JSON.stringify(window.__wl || [])`))
check('opening a notebook holds a screen wake lock', wl.includes('screen'), JSON.stringify(wl))

// the presets survived the reload: the brush nib is still the active one at its own width
const nibAfterReload = await cdp.eval(ACTIVE_NIB)
const widthAfterReload = await cdp.eval(ACTIVE_WIDTH)
check(
  'nib presets survive a reload',
  nibAfterReload === 'Brush' && widthAfterReload === 'Pen size 4.5',
  `${nibAfterReload} ${widthAfterReload}`,
)

await cdp.clickText('Back to library')
await sleep(900)
const releases = await cdp.eval(`window.__wlRel || 0`)
check('leaving the notebook releases the wake lock', releases >= 1, `${releases} release(s)`)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
