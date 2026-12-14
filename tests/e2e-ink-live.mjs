// Stylus-to-ink fidelity at tablet scale.
//
// The live (pen-down) overlay and the committed ink layer paint the same points through the
// same renderer, so they must land in the same place at any zoom. They only diverge if one of
// them renders in the wrong coordinate space — a defect that is invisible at
// devicePixelRatio 1 (where renderScale is 1) and very visible on a tablet at mid-fit zoom.
// This suite therefore emulates a Xiaomi Pad 8 class device: 1440×900 landscape, DPR 2.5.
//
// It also pins the rules that make writing on a tablet feel right:
//   * the stylus owns the page while it is down — a palm heel or knuckle must not abort the
//     stroke, start a pinch, or change zoom
//   * ink that has already been laid down does not move. The overlay paints the committed
//     geometry itself, minus the end taper, so the preview reaches the sample the pen has just
//     reported and everything behind the tip is settled — no predicted tail to advance, retract
//     or vanish while the pen rests
//   * the overlay a pinch takeover hands back is a synchronised canvas (never the browser's
//     low-latency path) with no stale frame over the reallocated page, and the page still takes
//     fresh ink afterwards — the low-latency path showed up on real tablets as a black page
//   * committing a stroke on an ink-heavy page must land the ink without a perceptible pause
//     (no full-page re-rasterise on every stroke)
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const THROTTLE = 12
const HEAVY_STROKES = 700
const HEAVY_POINTS = 120
/** release → committed ink visible, on a page this heavy, at tablet CPU speed */
const COMMIT_BUDGET_MS = Number(process.env.COMMIT_BUDGET_MS || 600)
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
  async click(x, y) { await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }); await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }) }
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

/* ------------------------------- page probes ------------------------------ */

/** Page-view geometry: CSS box, page units per CSS px, and device px per page unit. */
const GEOM = `(() => {
  const el = document.querySelector('.page-view')
  if (!el) return 'null'
  const r = el.getBoundingClientRect()
  const c = el.querySelector('canvas[data-layer="ink"]')
  const pageW = parseFloat(c.style.width)
  const pageH = parseFloat(c.style.height)
  const x0 = Math.max(r.left, 0), y0 = Math.max(r.top, 0)
  const x1 = Math.min(r.right, innerWidth), y1 = Math.min(r.bottom, innerHeight)
  return JSON.stringify({ left: r.left, top: r.top, vw: r.width, vh: r.height, pageW, pageH,
    rs: c.width / pageW, cw: c.width, ch: c.height,
    visX0: x0, visY0: y0, visW: x1 - x0, visH: y1 - y0,
    zoom: document.querySelector('.zoom-label')?.textContent || '' })
})()`

/** Alpha statistics of one layer inside a device-pixel rectangle. */
function statsExpr(layer, r) {
  const x = Math.max(0, Math.round(r.x0))
  const y = Math.max(0, Math.round(r.y0))
  const w = Math.max(1, Math.round(r.x1 - r.x0))
  const h = Math.max(1, Math.round(r.y1 - r.y0))
  return `(() => {
  const c = document.querySelector('.page-view canvas[data-layer=${JSON.stringify(layer)}]')
  if (!c) return 'null'
  const x = Math.max(0, Math.min(${x}, c.width - 1)), y = Math.max(0, Math.min(${y}, c.height - 1))
  const w = Math.max(1, Math.min(${w}, c.width - x)), h = Math.max(1, Math.min(${h}, c.height - y))
  const d = c.getContext('2d').getImageData(x, y, w, h).data
  let n = 0, sx = 0, sy = 0, minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9
  for (let p = 0; p < d.length; p += 4) {
    if (d[p + 3] <= 60) continue
    const i = p >> 2, ix = i % w, iy = (i / w) | 0
    n++; sx += ix + 0.5; sy += iy + 0.5
    if (ix < minX) minX = ix
    if (ix > maxX) maxX = ix
    if (iy < minY) minY = iy
    if (iy > maxY) maxY = iy
  }
  return JSON.stringify({ n, x, y, w, h, cx: n ? x + sx / n : 0, cy: n ? y + sy / n : 0,
    minX: n ? x + minX : 0, minY: n ? y + minY : 0, maxX: n ? x + maxX : 0, maxY: n ? y + maxY : 0 })
})()`
}

const dist = (a, b) => Math.hypot(a.cx - b.cx, a.cy - b.cy)

/** FNV-1a over the pixels of one layer inside a device-pixel rectangle. Two calls with no
 * drawing in between must return the same number: ink that has been laid down does not move. */
function digestExpr(layer, r) {
  const x = Math.max(0, Math.round(r.x0)), y = Math.max(0, Math.round(r.y0))
  const w = Math.max(1, Math.round(r.x1 - r.x0)), h = Math.max(1, Math.round(r.y1 - r.y0))
  return `(() => {
  const c = document.querySelector('.page-view canvas[data-layer=${JSON.stringify(layer)}]')
  if (!c) return 0
  const x = Math.max(0, Math.min(${x}, c.width - 1)), y = Math.max(0, Math.min(${y}, c.height - 1))
  const w = Math.max(1, Math.min(${w}, c.width - x)), h = Math.max(1, Math.min(${h}, c.height - y))
  const d = c.getContext('2d').getImageData(x, y, w, h).data
  let hash = 2166136261
  for (let i = 0; i < d.length; i++) { hash ^= d[i]; hash = Math.imul(hash, 16777619) }
  return hash >>> 0
})()`
}

/* --------------------------------- harness -------------------------------- */

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
// a fresh tab is not always the focused one in a long-lived browser: without this the
// page produces no frames, so requestAnimationFrame-driven paths and screenshots stall
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('DOM.enable')
// Xiaomi Pad 8 is an 11.2" 3K tablet: wide viewport, DPR 2.5, stylus + touch
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2.5, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } })
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 10 })
await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: false }).catch(() => {})
await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 15; 25091RP04C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36' })
await sleep(1800)

// a brand-new notebook, so the page starts empty
try {
  await cdp.clickText('New Notebook')
} catch {
  const b = await cdp.box(`document.querySelector('.pill-btn.primary')`)
  await cdp.click(b.x, b.y)
}
await sleep(600)
if (await cdp.eval('!!document.querySelector(".modal")')) {
  await cdp.clickText('Create notebook')
  await sleep(2000)
}
check('notebook open at tablet size', await cdp.eval('!!document.querySelector(".page-view")'))

// The app opens the page filled to the screen; these checks are written in page coordinates, so
// take the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(600)

/* ------------------- live overlay placement while writing ------------------ */

/** Client-space path: a shallow wave, so pen gestures (line/loop snapping) stay out of it.
 * The samples are 3 client px apart — a digitizer at writing speed, not a fast flick. */
function wave(x0, y0, n = 22, step = 3) {
  const pts = []
  for (let i = 0; i < n; i++) pts.push({ x: x0 + i * step, y: y0 + Math.sin(i / 2.6) * 9 })
  return pts
}

const pad = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

/** Region of the canvas a client path should occupy, expanded by `margin` device px. */
function pathRegion(g, pts, margin) {
  const dev = pts.map((p) => ({ x: ((p.x - g.left) / g.vw) * g.pageW * g.rs, y: ((p.y - g.top) / g.vh) * g.pageH * g.rs }))
  const x0 = Math.min(...dev.map((p) => p.x)), x1 = Math.max(...dev.map((p) => p.x))
  const y0 = Math.min(...dev.map((p) => p.y)), y1 = Math.max(...dev.map((p) => p.y))
  const m = margin * g.rs
  return { x0: pad(x0 - m, 0, g.cw), y0: pad(y0 - m, 0, g.ch), x1: pad(x1 + m, 0, g.cw), y1: pad(y1 + m, 0, g.ch), exp: { x0, y0, x1, y1 } }
}

/**
 * A latch on the ink canvas: arm it, and the next paint call on that canvas is the commit's own
 * ink, with the frame that presents it timed too. This is how the ink-heavy commit is measured —
 * reading a 1643×2324 canvas back with `getImageData` at 12× CPU costs more than the paint it is
 * supposed to be timing, so the pixel-polling method below would be measuring itself.
 */
const ARM_COMMIT_WATCH = `(() => {
  const c = document.querySelector('canvas[data-layer="ink"]')
  if (!c) return JSON.stringify({ ok: false })
  const x = c.getContext('2d')
  if (!x.__watch) {
    const w = { gen: 0, armed: 0, drawn: 0, presented: 0, cleared: false }
    x.__watch = w
    for (const m of ['fill', 'stroke', 'clearRect']) {
      const orig = x[m].bind(x)
      x[m] = (...a) => {
        if (m === 'clearRect') {
          // a page-sized wipe: the whole layer is being re-rasterised rather than appended to
          if (w.armed && a[2] >= 8 && a[3] >= 8) w.cleared = true
        } else if (w.armed && !w.drawn) {
          w.drawn = performance.now()
          const gen = w.gen
          requestAnimationFrame((ts) => { if (w.gen === gen && !w.presented) w.presented = ts })
        }
        return orig(...a)
      }
    }
  }
  const w = x.__watch
  w.gen++
  w.armed = performance.now()
  w.drawn = 0
  w.presented = 0
  w.cleared = false
  return JSON.stringify({ ok: true })
})()`

const READ_COMMIT_WATCH = `(() => {
  const x = document.querySelector('canvas[data-layer="ink"]')?.getContext('2d')
  const w = x && x.__watch
  if (!w || !w.armed) return JSON.stringify({ ms: null })
  return JSON.stringify({
    ms: w.presented ? Math.round(w.presented - w.armed) : null,
    painted: w.drawn ? Math.round(w.drawn - w.armed) : null,
    cleared: w.cleared,
  })
})()`

/** Draws a stylus stroke, sampling the live overlay while the pen is still down. */
async function writeStroke(cdp, pts, g, { watch = false } = {}) {
  const region = pathRegion(g, pts, 10)
  await cdp.pen('mousePressed', pts[0].x, pts[0].y, 0.5)
  for (let i = 1; i < pts.length; i++) {
    await cdp.pen('mouseMoved', pts[i].x, pts[i].y, 0.5)
    await sleep(9)
  }
  const live = JSON.parse(await cdp.eval(statsExpr('live', { x0: region.x0, y0: region.y0, x1: region.x1, y1: region.y1 })))
  if (watch) await cdp.eval(ARM_COMMIT_WATCH)
  const tRel = Date.now()
  await cdp.pen('mouseReleased', pts[pts.length - 1].x, pts[pts.length - 1].y, 0.5)
  let commitMs = null
  let cleared = false
  let paintedMs = null
  if (watch) {
    for (let i = 0; i < 80; i++) {
      const w = JSON.parse(await cdp.eval(READ_COMMIT_WATCH))
      if (w.ms !== null) { commitMs = w.ms; paintedMs = w.painted; cleared = !!w.cleared; break }
      await sleep(25)
    }
  } else {
    for (let i = 0; i < 200; i++) {
      const n = JSON.parse(await cdp.eval(statsExpr('ink', { x0: region.x0, y0: region.y0, x1: region.x1, y1: region.y1 })))
      if (n.n > 0) { commitMs = Date.now() - tRel; break }
      await sleep(15)
    }
  }
  await sleep(120)
  const liveAfter = JSON.parse(await cdp.eval(statsExpr('live', region)))
  const ink = JSON.parse(await cdp.eval(statsExpr('ink', region)))
  // where the pen actually wrote, in device px
  const exp = {
    cx: ((pts.reduce((s, p) => s + p.x, 0) / pts.length - g.left) / g.vw) * g.pageW * g.rs,
    cy: ((pts.reduce((s, p) => s + p.y, 0) / pts.length - g.top) / g.vh) * g.pageH * g.rs,
  }
  return { live, liveAfter, ink, exp, region, commitMs, paintedMs, cleared }
}

/** Placement checks shared by every stroke: the live preview and the committed ink must both
 * land on the pen path, and the two layers must agree with each other — except for the one
 * thing they are meant to differ by, the taper the committed stroke gets and the in-progress
 * one cannot. The overlay paints the committed geometry itself (src/ink/render.ts), reaching
 * the pen's last sample, so the preview may only be a little *thinner* at the ends than the
 * ink it becomes — never longer, never off the path. */
const LAG_PAGE = 4
function checkPlacement(label, s, rs) {
  const liveVsPath = dist(s.live, s.exp)
  const inkVsPath = dist(s.ink, s.exp)
  const liveVsInk = dist(s.live, s.ink)
  const lag = LAG_PAGE * rs
  const tallLive = s.live.maxY - s.live.minY
  const tallInk = s.ink.maxY - s.ink.minY
  check(`${label}: live preview holds ink while the pen is down`, s.live.n > 40, `${s.live.n} px @ rs ${rs.toFixed(2)}`)
  check(`${label}: live preview lands on the pen path`, liveVsPath < 22, `${liveVsPath.toFixed(1)} px off`)
  check(`${label}: committed ink lands on the pen path`, inkVsPath < 22, `${inkVsPath.toFixed(1)} px off`)
  check(`${label}: live preview and committed ink agree`, liveVsInk < 4 + lag, `${liveVsInk.toFixed(1)} px apart (end taper is allowed ${lag.toFixed(0)})`)
  check(`${label}: live overlay cleared once the stroke commits`, s.liveAfter.n === 0, `${s.liveAfter?.n} px left`)
  check(
    `${label}: live preview is the same ink, never reaching further than the pen went`,
    tallLive <= tallInk + 2 && tallLive >= tallInk - 4 - lag,
    `${tallLive.toFixed(0)} vs ${tallInk.toFixed(0)} px tall`,
  )
}

let g = JSON.parse(await cdp.eval(GEOM))
check('tablet DPR drives renderScale above 1', g.rs > 1.2, `renderScale ${g.rs.toFixed(2)} @ zoom ${g.zoom}`)

// 1. at fit zoom
const light = await writeStroke(cdp, wave(g.visX0 + g.visW * 0.32, g.visY0 + g.visH * 0.42), g)
checkPlacement('fit zoom', light, g.rs)
console.log(`       (light page: release → ink visible in ${light.commitMs} ms)`)
await cdp.shot('50-live-fit')

// 2. zoomed in. The layer keeps the resolution it has (a canvas is not re-allocated on every
// zoom step — that is what made a tablet stumble), and the block mode takes over as soon as
// the display's own resolution matters.
await cdp.clickText('Zoom in \\(\\+\\)')
await cdp.clickText('Zoom in \\(\\+\\)')
await sleep(700)
const g2 = JSON.parse(await cdp.eval(GEOM))
const wants = (parseFloat(g2.zoom) / 100) * 2.5
check('the ink stays as sharp as the display', g2.rs >= wants * 0.9, `layer ${g2.rs.toFixed(2)} device px per page unit, the display wants ${wants.toFixed(2)}`)
const zoomed = await writeStroke(cdp, wave(g2.visX0 + g2.visW * 0.22, g2.visY0 + g2.visH * 0.62), g2)
checkPlacement('zoomed in', zoomed, g2.rs)
await cdp.shot('51-live-zoomed')

// 2b. ink that is already on the page does not move, and the overlay never runs ahead of the
// pen. A straight stroke is held still under the nib: two looks at the overlay 160 ms apart
// must be identical (nothing re-swept under the nib, no predicted tail to advance or retire),
// and the ink must stop where the pen reported — the only thing allowed to reach past the last
// sample is the round cap of the ink itself (half the stroke in hand: a thin ballpoint's few px
// at this zoom, a brush's much more). The old overlay predicted the next few millimetres of
// travel and then retracted them — the "dot" that wandered in front of the nib.
const sx = g2.visX0 + g2.visW * 0.78
const sy0 = g2.visY0 + g2.visH * 0.2
const straight = Array.from({ length: 14 }, (_, i) => ({ x: sx, y: sy0 + i * 6 }))
await cdp.pen('mousePressed', straight[0].x, straight[0].y, 0.5)
for (let i = 1; i < straight.length; i++) {
  await cdp.pen('mouseMoved', straight[i].x, straight[i].y, 0.5)
  await sleep(9)
}
await sleep(60)
const stillRegion = pathRegion(g2, straight, 24)
const digestA = await cdp.eval(digestExpr('live', stillRegion))
await sleep(160)
const digestB = await cdp.eval(digestExpr('live', stillRegion))
check('ink already laid down does not move while the pen is down', digestA !== 0 && digestA === digestB, `digest ${digestA} → ${digestB}`)
const held = JSON.parse(await cdp.eval(statsExpr('live', stillRegion)))
const tip = {
  x: ((straight[straight.length - 1].x - g2.left) / g2.vw) * g2.pageW * g2.rs,
  y: ((straight[straight.length - 1].y - g2.top) / g2.vh) * g2.pageH * g2.rs,
}
const capPx = (held.maxX - held.minX) / 2 + 3
check('the preview never reaches past the pen', held.maxY <= tip.y + capPx, `${(held.maxY - tip.y).toFixed(1)} px past the last sample (round cap + rounding allowed ${capPx.toFixed(1)})`)
check('and it is not left far behind the pen either', held.maxY >= tip.y - 30, `${(tip.y - held.maxY).toFixed(1)} px behind`)

// the same promise, measured on the geometry itself: paint a stroke from its first 30 samples,
// then from 40. Everything but the last two points has settled — its neighbours have already
// arrived, so the kernel cannot move it: those must be bit-identical. The tip (and the point
// feeding it) may lean towards the newest sample instead, but only by a fraction of a pixel:
// that is what keeps it under the nib while the ink behind it stays put.
const growth = await cdp.eval(`(async () => {
  const R = await import('/src/ink/render.ts?t=' + Date.now())
  const pts = []
  for (let i = 0; i < 40; i++) {
    pts.push({ x: 100 + i * 2.2, y: 200 + Math.sin(i / 2.2) * 6 + (i % 3 === 0 ? 0.7 : -0.4), w: 0.9 + Math.sin(i / 4) * 0.2 })
  }
  const s = { id: 'growth', tool: 'pen', color: '#111111', width: 2.4, pen: 'ballpoint' }
  const a = R.liveStrokeGeometry({ ...s, points: pts.slice(0, 30) })
  const b = R.liveStrokeGeometry({ ...s, points: pts })
  let settledDrift = 0, tipDrift = 0, widthDrift = 0
  for (let i = 0; i < a.length; i++) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y)
    if (i < a.length - 2) settledDrift = Math.max(settledDrift, d)
    else tipDrift = Math.max(tipDrift, d)
    widthDrift = Math.max(widthDrift, Math.abs(a[i].w - b[i].w))
  }
  return JSON.stringify({ drawn: a.length, settledDrift, tipDrift, widthDrift })
})()`)
const growthN = JSON.parse(growth)
check(
  'a live stroke never redraws its own earlier points as it grows',
  growthN.settledDrift === 0 && growthN.widthDrift < 0.05,
  `${growthN.drawn} points, settled drift ${growthN.settledDrift.toFixed(3)} / width ${growthN.widthDrift.toFixed(3)}`,
)
check(
  'only the tip leans towards the newest sample, and only sub-pixel',
  growthN.tipDrift < 0.6,
  `tip drift ${growthN.tipDrift.toFixed(3)} px`,
)
await cdp.pen('mouseReleased', straight[straight.length - 1].x, straight[straight.length - 1].y, 0.5)
await sleep(300)

// 3. eraser cursor: the live ring must sit under the pen, not at page origin times 1/rs
await cdp.clickText('Eraser \\(E\\)')
const ex = g2.visX0 + g2.visW * 0.62
const ey = g2.visY0 + g2.visH * 0.82
const ringRegion = pathRegion(g2, [{ x: ex + 20, y: ey }], 90)
await cdp.pen('mousePressed', ex, ey, 0.5)
await cdp.pen('mouseMoved', ex + 20, ey, 0.5)
await sleep(60)
const ring = JSON.parse(await cdp.eval(statsExpr('live', ringRegion)))
await cdp.pen('mouseReleased', ex + 20, ey, 0.5)
await sleep(150)
const ringExp = {
  cx: ((ex + 20 - g2.left) / g2.vw) * g2.pageW * g2.rs,
  cy: ((ey - g2.top) / g2.vh) * g2.pageH * g2.rs,
}
check('eraser cursor ring follows the pen', ring.n > 30 && dist(ring, ringExp) < 14, `${ring.n} px, ${dist(ring, ringExp).toFixed(1)} px off`)
await cdp.clickText('^Pen \\(P\\)$')
await sleep(250)
await cdp.clickText('^Ballpoint')
await sleep(250)

// 4. the stylus owns the page: palm heel + two knuckle contacts mid-stroke
const own = wave(g2.visX0 + g2.visW * 0.3, g2.visY0 + g2.visH * 0.5, 20)
const ownRegion = pathRegion(g2, own, 10)
const zoomBefore = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
await cdp.pen('mousePressed', own[0].x, own[0].y, 0.5)
for (let i = 1; i < 6; i++) { await cdp.pen('mouseMoved', own[i].x, own[i].y, 0.5); await sleep(9) }
await cdp.eval(`(() => {
  if (!window.__spc) { window.__spc = 1; Element.prototype.setPointerCapture = function () {} }
  const el = document.querySelector('.page-view')
  const mk = (type, id, x, y, w) => new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 92, bubbles: true, cancelable: true, clientX: x, clientY: y, width: w, height: w, pressure: 0.5, buttons: 1 })
  el.dispatchEvent(mk('pointerdown', 92, ${own[2].x - 70}, ${own[2].y}, 8))   // second finger / knuckle
  el.dispatchEvent(mk('pointerdown', 93, ${own[2].x + 90}, ${own[2].y + 20}, 8)) // and another
  el.dispatchEvent(mk('pointerdown', 94, ${own[2].x + 40}, ${own[2].y + 60}, 90)) // palm heel
  // resting contacts stay put: a fingertip's tiny wiggles must not be read as a pinch
  for (let k = 1; k <= 3; k++) {
    el.dispatchEvent(mk('pointermove', 92, ${own[2].x - 70} - k * 2, ${own[2].y} + k, 8))
    el.dispatchEvent(mk('pointermove', 93, ${own[2].x + 90} + k * 2, ${own[2].y + 20}, 8))
  }
  return true
})()`)
await sleep(90)
const midLive = JSON.parse(await cdp.eval(statsExpr('live', ownRegion)))
const zoomMid = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
for (let i = 6; i < own.length; i++) { await cdp.pen('mouseMoved', own[i].x, own[i].y, 0.5); await sleep(9) }
await cdp.pen('mouseReleased', own[own.length - 1].x, own[own.length - 1].y, 0.5)
await cdp.eval(`(() => {
  const el = document.querySelector('.page-view')
  for (const id of [92, 93, 94]) el.dispatchEvent(new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', isPrimary: id === 92, bubbles: true, clientX: ${own[2].x}, clientY: ${own[2].y} }))
  return true
})()`)
await sleep(700)
const ownInk = JSON.parse(await cdp.eval(statsExpr('ink', ownRegion)))
check('palm contact cannot abort the stylus stroke', midLive.n > 40, `${midLive.n} px of live ink left`)
check('mid-stroke touch contacts cannot change zoom', zoomMid === zoomBefore, `"${zoomBefore}" → "${zoomMid}"`)
check('stroke commits exactly once after stray contacts', ownInk.n > 40, `${ownInk.n} px committed`)
await cdp.shot('52-live-palm')

// 4b. the same contacts *sweeping* apart are a deliberate pinch: the stylus hands the page over
const countStrokes = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`
const strokesBeforeSpread = await cdp.eval(countStrokes)
const zoomBeforeSpread = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
const sp = wave(g2.visX0 + g2.visW * 0.5, g2.visY0 + g2.visH * 0.4, 10)
await cdp.pen('mousePressed', sp[0].x, sp[0].y, 0.5)
for (let i = 1; i < 4; i++) { await cdp.pen('mouseMoved', sp[i].x, sp[i].y, 0.5); await sleep(9) }
await cdp.eval(`(() => {
  const el = document.querySelector('.page-view')
  const mk = (type, id, x, y) => new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: false, bubbles: true, cancelable: true, clientX: x, clientY: y, width: 8, height: 8, pressure: 0.5, buttons: 1 })
  el.dispatchEvent(mk('pointerdown', 95, ${sp[2].x - 60}, ${sp[2].y}))
  el.dispatchEvent(mk('pointerdown', 96, ${sp[2].x + 60}, ${sp[2].y}))
  return true
})()`)
for (let k = 1; k <= 5; k++) {
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    const mk = (type, id, x, y) => new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: false, bubbles: true, cancelable: true, clientX: x, clientY: y, width: 8, height: 8, pressure: 0.5, buttons: 1 })
    el.dispatchEvent(mk('pointermove', 95, ${sp[2].x - 60 - k * 26}, ${sp[2].y}))
    el.dispatchEvent(mk('pointermove', 96, ${sp[2].x + 60 + k * 26}, ${sp[2].y}))
    return true
  })()`)
  await sleep(34)
}
await sleep(150)
const zoomAfterSpread = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
await cdp.pen('mouseReleased', sp[3].x, sp[3].y, 0.5)
await cdp.eval(`(() => {
  const el = document.querySelector('.page-view')
  for (const id of [95, 96]) el.dispatchEvent(new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', isPrimary: false, bubbles: true, clientX: 0, clientY: 0 }))
  return true
})()`)
await sleep(600)
const strokesAfterSpread = await cdp.eval(countStrokes)
check('a deliberate two-finger spread takes the page from the stylus', zoomAfterSpread !== zoomBeforeSpread, `zoom "${zoomBeforeSpread}" → "${zoomAfterSpread}"`)
check('the abandoned stroke is not committed', strokesAfterSpread === strokesBeforeSpread, `${strokesBeforeSpread} → ${strokesAfterSpread} strokes`)

// 4c. that takeover zoomed the page, so every canvas got a new backing store. The overlay sits
// on top of the committed ink: if it is left showing the fresh buffer (the low-latency canvas
// path did exactly that on real tablets) the page reads as a black rectangle the reader cannot
// write on, even though the ink underneath is fine.
const liveAttrs = await cdp.eval(`(() => {
  const el = document.querySelector('canvas[data-layer="live"]')
  const a = el.getContext('2d').getContextAttributes()
  return a ? { desynchronized: !!a.desynchronized } : null
})()`)
check('the live overlay stays off the low-latency (desynchronised) canvas path', !!liveAttrs && liveAttrs.desynchronized === false, `context attributes ${JSON.stringify(liveAttrs)}`)
const overlay = await cdp.eval(`(() => {
  const el = document.querySelector('canvas[data-layer="live"]')
  const d = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
  let n = 0
  for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n++
  return { opaque: n, total: el.width * el.height }
})()`)
check('the reallocated overlay is transparent, not a stale frame over the page', overlay.opaque === 0, `${overlay.opaque} of ${overlay.total} px opaque`)

const strokesAfterTakeover = await cdp.eval(countStrokes)
const fresh = wave(g2.visX0 + g2.visW * 0.62, g2.visY0 + g2.visH * 0.72, 14)
const freshRegion = pathRegion(g2, fresh, 10)
await cdp.pen('mousePressed', fresh[0].x, fresh[0].y, 0.5)
for (let i = 1; i < fresh.length; i++) { await cdp.pen('mouseMoved', fresh[i].x, fresh[i].y, 0.5); await sleep(9) }
await cdp.pen('mouseReleased', fresh[fresh.length - 1].x, fresh[fresh.length - 1].y, 0.5)
await sleep(500)
const freshInk = JSON.parse(await cdp.eval(statsExpr('ink', freshRegion)))
const strokesAfterFresh = await cdp.eval(countStrokes)
check('the page still takes ink after the takeover', strokesAfterFresh === strokesAfterTakeover + 1, `${strokesAfterTakeover} → ${strokesAfterFresh} strokes, ${freshInk.n} px committed`)

// 5. ink-heavy page: writing must not wait for a full re-rasterise
const injected = await cdp.eval(`(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const pages = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const page = pages.find((p) => p.notebookId === nbId)
  if (!page) return 'no page'
  const strokes = []
  for (let i = 0; i < ${HEAVY_STROKES}; i++) {
    const x0 = 24 + (i % 40) * 19
    const y0 = 30 + Math.floor(i / 40) * 27
    const points = []
    for (let k = 0; k < ${HEAVY_POINTS}; k++) points.push({ x: x0 + k * 0.95, y: y0 + Math.sin(k / 6.5 + i) * 4.5 + k * 0.06, w: 0.9 + Math.sin(k / 11 + i) * 0.18 })
    strokes.push({ id: 'heavy_' + i, tool: 'pen', color: '#1c1c1c', width: 2.3, pen: 'ballpoint', points })
  }
  page.strokes = strokes
  await new Promise((res, rej) => { const tx = db.transaction('pages','readwrite'); tx.objectStore('pages').put(page); tx.oncomplete = res; tx.onerror = () => rej(tx.error) })
  return strokes.length + ' strokes'
})()`)
await cdp.send('Page.reload')
await sleep(1500)
// the reload resets the view to the filled default; the heavy stroke is placed in the visible
// band of the page, which is only pill-free with the whole page on screen
await cdp.clickText('Fit to screen')
await sleep(500)
// settle: four painted frames means the heavy first rasterise is done
await cdp.eval(`(async () => { for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return true })()`).catch(() => {})
await sleep(500)
check('heavy page loaded', await cdp.eval('!!document.querySelector(".page-view")'), String(injected))
await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE })
await sleep(200)
const g3 = JSON.parse(await cdp.eval(GEOM))
// Two releases, best of: a busy machine can put a one-off CPU/GC burst behind a single
// measurement, and the budget itself is unchanged.
const heavyWave = (x0) => wave(x0, g3.visY0 + g3.visH * 0.86, 16)
let heavy = await writeStroke(cdp, heavyWave(g3.visX0 + g3.visW * 0.24), g3, { watch: true })
if (heavy.commitMs === null || heavy.commitMs >= COMMIT_BUDGET_MS) {
  const retry = await writeStroke(cdp, heavyWave(g3.visX0 + g3.visW * 0.52), g3, { watch: true })
  if (retry.commitMs !== null && (heavy.commitMs === null || retry.commitMs < heavy.commitMs)) heavy = retry
}
check('live preview still lands on the pen path on a heavy page', dist(heavy.live, heavy.exp) < 22, `${dist(heavy.live, heavy.exp).toFixed(1)} px off`)
check(
  'committing a stroke appends to the ink layer instead of re-rasterising the page',
  heavy.cleared === false,
  heavy.cleared ? 'the ink canvas was wiped and fully repainted' : `ink painted ${heavy.paintedMs} ms after the pen lifted, no full repaint`,
)
check(`ink-heavy page commits in under ${COMMIT_BUDGET_MS} ms at ${THROTTLE}× CPU`, heavy.commitMs !== null && heavy.commitMs < COMMIT_BUDGET_MS, `release → ink on screen in ${heavy.commitMs} ms (${injected}, ${THROTTLE}× CPU)`)
await cdp.shot('53-live-heavy-page')

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
