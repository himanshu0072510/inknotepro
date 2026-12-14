// Ruler & protractor e2e: a straight edge laid on the page.
//
//   - the edge lives in the tool row without becoming the tool: pressing R (or its button) lays
//     a 15 cm rule on the sheet, the pen stays in hand, and the ruler's own options appear
//     (Ruler | Protractor, mm | inch);
//   - a stroke that starts on the drawing edge is locked to it: however the hand wanders, the
//     page gets one straight line, while a stroke that starts away from the edge stays free;
//   - the readout follows the nib while a locked stroke is drawn — the length and the angle, on
//     the live layer, gone again the moment the hand lifts;
//   - the two knobs move and turn the edge, rotation snapping to whole degrees with a 15° magnet;
//   - the protractor measures and draws angles along its baseline;
//   - the placement is remembered, but the edge is never restored in hand: a reload starts with
//     the ruler off the page, one keypress from where it was left.
//
// Positions are taken from the page and the overlay each time rather than assumed, so the
// suite works at whatever zoom `Fit to screen` lands on.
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
  /** A pointer drag with the mouse: the knobs are for the off hand, the stylus draws. */
  async mouse(type, x, y) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height }) })()`)) }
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
  async key(k) {
    const code = 'Key' + k.toUpperCase()
    const vk = k.toUpperCase().charCodeAt(0)
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk })
    await sleep(260)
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

// the edge's placement is remembered across sessions (and the browser profile is shared
// between runs): start from the place the app hands it over at, not from where the last run
// left it — the rule is 15 cm long, and a pose that has it hanging off the page cannot be
// grabbed by its far knob
await cdp.eval(`(() => { const raw = JSON.parse(localStorage.getItem('inknote.presets') || '{}'); delete raw.ruler; localStorage.setItem('inknote.presets', JSON.stringify(raw)); return true })()`)
await cdp.send('Page.reload')
await sleep(1900)

/* --------------------------------- probes --------------------------------- */

/** The page's strokes — every sample — straight out of IndexedDB. */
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
  return JSON.stringify(page.strokes.map((s) => ({ tool: s.tool, points: s.points.map((p) => [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100]) })))
})()`
const strokes = async () => {
  // the page is autosaved on a debounce: wait for the app to have written it before reading it
  for (let i = 0; i < 30; i++) {
    const label = await cdp.eval(`document.querySelector('.save-label')?.textContent?.trim() || ''`)
    if (/Saved/.test(label)) break
    await sleep(100)
  }
  return JSON.parse(await cdp.eval(PAGE_STROKES))
}

/** Ink pixels inside a client-coordinate box on a layer — `ink` committed, `live` mid-stroke. */
const layerIn = (layer) => (x0, y0, x1, y1) => `(() => {
  const c = document.querySelector('canvas[data-layer="${layer}"]')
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
const inkIn = (b) => cdp.eval(layerIn('ink')(b[0], b[1], b[2], b[3]))
const liveIn = (b) => cdp.eval(layerIn('live')(b[0], b[1], b[2], b[3]))
const livePx = () => cdp.eval(`(() => {
  const c = document.querySelector('canvas[data-layer="live"]')
  if (!c) return -1
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let n = 0
  for (let i = 3; i < d.length; i += 4) if (d[i] > 12) n++
  return n
})()`)

/** Where the page is on screen, and page units -> client pixels. */
const measure = async () => JSON.parse(await cdp.eval(`(() => {
  const v = document.querySelector('.page-view')
  const r = v.getBoundingClientRect()
  return JSON.stringify({ left: r.left, top: r.top, w: r.width, h: r.height, pw: v.offsetWidth, ph: v.offsetHeight, scale: r.width / v.offsetWidth })
})()`))
const client = (view, x, y) => ({ x: view.left + x * view.scale, y: view.top + y * view.scale })
/** A point `d` along the edge from its origin, `lift` units above the drawing edge. */
const onEdge = (view, o, angle, d, lift) =>
  client(view, o.x + Math.cos(angle) * d + Math.sin(angle) * lift, o.y + Math.sin(angle) * d - Math.cos(angle) * lift)

/** The edge as it lies now: its origin in page units, its angle, its face and its two knobs. */
const edge = async () => {
  const view = await measure()
  const info = JSON.parse(await cdp.eval(`(() => {
    const o = document.querySelector('.ruler-overlay')
    if (!o) return JSON.stringify({ present: false })
    const r = o.getBoundingClientRect()
    const m = getComputedStyle(o).transform
    const n = /matrix\\(([^)]+)\\)/.exec(m)
    const v = n ? n[1].split(',').map(Number) : [1, 0, 0, 1, 0, 0]
    const face = document.querySelector('.ruler-face')
    const f = face ? face.getBoundingClientRect() : null
    return JSON.stringify({
      present: true,
      at: [r.left, r.top],
      angle: Math.atan2(v[1], v[0]),
      knobs: [...document.querySelectorAll('.ruler-handle')].map((b) => { const q = b.getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2] }),
      face: f ? { w: f.width, h: f.height } : null,
      // the face's own size, before the page turns it: the box on screen is the rotated one
      faceAttr: face && face.tagName.toLowerCase() === 'svg' ? { w: +face.getAttribute('width'), h: +face.getAttribute('height') } : null,
      labels: [...document.querySelectorAll('.ruler-num')].map((e) => e.textContent),
    })
  })()`))
  if (!info.present) return info
  info.x = (info.at[0] - view.left) / view.scale
  info.y = (info.at[1] - view.top) / view.scale
  info.view = view
  return info
}

/** The distances of a stroke's samples across and along an edge line, in page units. */
const stretch = (points, origin, angle) => {
  const c = Math.cos(angle), s = Math.sin(angle)
  const across = points.map(([x, y]) => -(x - origin.x) * s + (y - origin.y) * c)
  const along = points.map(([x, y]) => (x - origin.x) * c + (y - origin.y) * s)
  return { across, along, acrossMin: Math.min(...across), acrossMax: Math.max(...across), alongMin: Math.min(...along), alongMax: Math.max(...along) }
}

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
  await sleep(650)
  return last
}

/* -------------------------------- the editor ------------------------------- */

await cdp.clickText('New Notebook')
await cdp.clickText('Create notebook')
await sleep(1700)
check('editor open', await cdp.eval('!!document.querySelector(".page-view")'))
await cdp.clickText('Fit to screen')
await sleep(600)
// the pen in hand: the pen button opens the palette of pens, and one of them is picked
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(300)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Ballpoint/.test(b.textContent))`)
await sleep(200)

/* --------------------------- 1. a tool that is not ------------------------- */

const b0 = JSON.parse(await cdp.eval(`(() => {
  const b = document.querySelector('.ruler-btn')
  if (!b) return JSON.stringify({ missing: true })
  return JSON.stringify({
    title: b.getAttribute('title') || '',
    tool: b.classList.contains('tool-btn'),
    active: b.classList.contains('active'),
    overlay: !!document.querySelector('.ruler-overlay'),
    segs: document.querySelectorAll('.seg-btn').length,
    activeTool: document.querySelector('.tool-btn.active')?.getAttribute('title') || '',
  })
})()`))
check('the tool row carries a ruler button', !b0.missing && /Ruler \(R\)/.test(b0.title), b0.title)
check('it is not one of the drawing tools', b0.tool === false)
check('and the ruler starts off the page', b0.active === false && b0.overlay === false && b0.segs === 0)
check('the pen is still the tool in hand', /^Pen/.test(b0.activeTool), b0.activeTool)

/* ------------------------------ 2. laying it down -------------------------- */

await cdp.key('r')
let e = await edge()
const L = JSON.parse(await cdp.eval(`(() => {
  const o = document.querySelector('.ruler-overlay')
  if (!o) return JSON.stringify({ present: false })
  return JSON.stringify({
    present: true,
    handles: document.querySelectorAll('.ruler-handle').length,
    ticks: document.querySelectorAll('.ruler-face line').length,
    labels: [...document.querySelectorAll('.ruler-num')].map((e) => e.textContent),
    segs: [...document.querySelectorAll('.seg')].map((s) => [...s.querySelectorAll('.seg-btn')].map((b) => (b.classList.contains('active') ? '*' : '') + b.textContent.trim()).join('|')),
    btn: document.querySelector('.ruler-btn').classList.contains('active'),
    activeTool: document.querySelector('.tool-btn.active')?.getAttribute('title') || '',
  })
})()`))
check('R lays the edge on the page', L.present === true)
check('...a face with a rule of ticks and its numbers', L.ticks > 140 && L.labels.length === 16, `${L.ticks} ticks, numbers ${L.labels[0]}..${L.labels.at(-1)}`)
check('...and a knob at each end', L.handles === 2, `${L.handles} knobs`)
check(
  'the ruler options come with it',
  L.segs.length === 2 && /\*Ruler\|Protractor/.test(L.segs[0]) && /\*mm\|inch/.test(L.segs[1]),
  L.segs.join('  '),
)
check('the button reads as on', L.btn === true)
check('the pen was not put down', /^Pen/.test(L.activeTool), L.activeTool)
await cdp.key('r')
check('R takes it off again', (await cdp.eval(`!document.querySelector('.ruler-overlay')`)) === true)
await cdp.key('r')
e = await edge()
check('and back on where it was', e.present === true && Math.abs(e.angle) < 0.001, `${e.x?.toFixed(1)}, ${e.y?.toFixed(1)}`)

// the laser needs a clear page: the edge steps aside while the light is in hand, and the pen
// brings it back exactly where it was — the edge itself is never moved by the change of tool
const beforeLaser = await edge()
await cdp.key('l')
check('the edge steps aside while the laser is in hand', (await cdp.eval(`!document.querySelector('.ruler-overlay')`)) === true)
await cdp.key('p')
const afterLaser = await edge()
check(
  '...and comes back with the pen where it was left',
  afterLaser.present === true &&
    Math.abs(afterLaser.x - beforeLaser.x) < 0.001 &&
    Math.abs(afterLaser.y - beforeLaser.y) < 0.001 &&
    Math.abs(afterLaser.angle - beforeLaser.angle) < 0.001,
  `${afterLaser.x?.toFixed(1)}, ${afterLaser.y?.toFixed(1)} @ ${((afterLaser.angle * 180) / Math.PI).toFixed(1)}°`,
)
await cdp.shot('70-ruler-laid')

/* ------------------------- 3. the edge's own geometry ---------------------- */

const mod = await cdp.eval(`(async () => {
  try {
    const m = await import('/src/ink/ruler.ts')
    const at = (r, x, y) => m.rulerLockAt(r, x, y)
    const r0 = { kind: 'ruler', x: 100, y: 200, angle: 0, imperial: false }
    const p = m.projectOnLock(at(r0, 300, 200), 320, 280)
    return JSON.stringify({
      mm: m.UNITS_PER_MM,
      length: m.RULER_LENGTH,
      radius: m.PROTRACTOR_RADIUS,
      lift: m.RULER_LIFT,
      band: [!!at(r0, 300, 200 - 26), !!at(r0, 300, 200 - 27), !!at(r0, 300, 208), !!at(r0, 300, 209)],
      ends: [!!at(r0, 100 + m.RULER_LENGTH + 59, 200), !!at(r0, 100 + m.RULER_LENGTH + 61, 200), !!at(r0, 39, 200)],
      angle: [m.snapRulerAngle((13 * Math.PI) / 180), m.snapRulerAngle((44 * Math.PI) / 180), m.snapRulerAngle((7 * Math.PI) / 180)],
      line: [m.lineAngleDeg(1, 0), m.lineAngleDeg(0, 1), m.lineAngleDeg(-1, -1)],
      text: [m.readoutText(192, 30, false), m.readoutText(192, 0, true)],
      projected: p,
    })
  } catch (err) {
    return JSON.stringify({ error: String(err && err.message ? err.message : err) })
  }
})()`)
const M = JSON.parse(mod)
check('the rule is drawn to scale', !M.error && Math.abs(M.mm - 96 / 25.4) < 1e-9 && Math.abs(M.length - 150 * M.mm) < 1e-6, M.error || `${M.length.toFixed(1)} units for 15 cm`)
check(
  'it catches a stroke just above the edge and not the plastic below it',
  M.band && M.band[0] && !M.band[1] && M.band[2] && !M.band[3],
  (M.band || []).join(','),
)
check('...nor one starting past its ends', M.ends && M.ends[0] && !M.ends[1] && !M.ends[2], (M.ends || []).join(','))
check(
  'rotation snaps to whole degrees, with a 15° magnet',
  M.angle && Math.abs(M.angle[0] - (15 * Math.PI) / 180) < 1e-9 && Math.abs(M.angle[1] - (45 * Math.PI) / 180) < 1e-9 && Math.abs(M.angle[2] - (7 * Math.PI) / 180) < 1e-9,
  (M.angle || []).map((a) => ((a * 180) / Math.PI).toFixed(0) + '°').join(' '),
)
check(
  'a line reports its angle from the horizontal, whichever way it was drawn',
  M.line && Math.abs(M.line[0]) < 1e-9 && Math.abs(M.line[1] - 90) < 1e-9 && Math.abs(M.line[2] - 45) < 1e-9,
  (M.line || []).join(' '),
)
check('the readout is millimetres or inches', M.text && M.text[0] === '50.8 mm · 30°' && M.text[1] === '2.00" · 0°', (M.text || []).join(' / '))
check(
  'a sample off the edge is pulled back onto it',
  M.projected && Math.abs(M.projected.y - 196) < 1e-9 && Math.abs(M.projected.x - 320) < 1e-9,
  JSON.stringify(M.projected),
)

/* ------------------------ 4. a stroke along the edge ----------------------- */

// start on the edge and wander far above it while moving along: the page must still get a line
const first = []
for (let i = 0; i <= 8; i++) first.push(onEdge(e.view, e, e.angle, 40 + (280 * i) / 8, i === 0 ? 2 : i % 2 ? 60 : 12))
await penStroke(first)
const straight = (await strokes()).at(-1)
const s1 = stretch(straight.points, { x: e.x, y: e.y }, e.angle)
check('a wandering hand still leaves one straight line', straight.points.length > 20 && s1.acrossMax - s1.acrossMin < 2, `${straight.points.length} samples, ${(s1.acrossMax - s1.acrossMin).toFixed(2)} units of bow`)
check('...held just above the edge, where the nib ran', Math.abs(s1.acrossMin + 4) < 1.2 && Math.abs(s1.acrossMax + 4) < 1.2, `across ${s1.acrossMin.toFixed(2)}..${s1.acrossMax.toFixed(2)}`)
check('...as long as the drag', Math.abs(s1.alongMax - s1.alongMin - 280) < 25, `${(s1.alongMax - s1.alongMin).toFixed(1)} units`)
const xs = straight.points.map((p) => p[0])
const lineBox = [
  e.view.left + Math.min(...xs) * e.view.scale,
  e.view.top + (e.y - 8) * e.view.scale,
  e.view.left + Math.max(...xs) * e.view.scale,
  e.view.top + (e.y - 1) * e.view.scale,
]
const inkOnLine = await inkIn(lineBox)
check('the ink is on the page along the edge', inkOnLine > 150, `${inkOnLine} px`)
const aboveBox = [
  e.view.left + 160 * e.view.scale,
  e.view.top + (e.y - 70) * e.view.scale,
  e.view.left + 300 * e.view.scale,
  e.view.top + (e.y - 30) * e.view.scale,
]
check('and none of the wander reached the page', (await inkIn(aboveBox)) === 0, `${await inkIn(aboveBox)} px above the rule`)
await cdp.shot('71-ruler-line')

// away from the edge, the same wobbling hand is a wobbly line
const free = []
for (let i = 0; i <= 8; i++) free.push(onEdge(e.view, e, e.angle, 140 + (200 * i) / 8, i === 0 ? 150 : i % 2 ? 178 : 122))
await penStroke(free)
const freeStroke = (await strokes()).at(-1)
const s2 = stretch(freeStroke.points, { x: e.x, y: e.y }, e.angle)
check('a stroke begun away from the edge is not caught by it', s2.acrossMin < -100 && s2.acrossMax - s2.acrossMin > 40, `across ${s2.acrossMin.toFixed(0)}..${s2.acrossMax.toFixed(0)}`)

/* ----------------------------- 5. the readout ------------------------------ */

// a locked stroke held with the nib still down: the readout lives on the live layer to the right
// of the nib, above it, and nothing of it stays once the hand lifts
const p0 = onEdge(e.view, e, e.angle, 60, 2)
await cdp.pen('mousePressed', p0.x, p0.y)
for (let i = 1; i <= 16; i++) {
  const q = onEdge(e.view, e, e.angle, 60 + i * 10, 2)
  await cdp.pen('mouseMoved', q.x, q.y)
  await sleep(12)
}
const heldTip = onEdge(e.view, e, e.angle, 220, 4)
const bubble = [heldTip.x + 6, heldTip.y - 90, heldTip.x + 230, heldTip.y - 6]
const beside = [heldTip.x - 230, heldTip.y - 90, heldTip.x - 6, heldTip.y - 6]
const inBubble = await liveIn(bubble)
const toTheLeft = await liveIn(beside)
check('the readout is drawn by the nib while the stroke is kept down', inBubble > 60, `${inBubble} px in the bubble`)
check('...and only there', toTheLeft < 20, `${toTheLeft} px on the other side`)
await cdp.shot('72-ruler-readout')
await cdp.pen('mouseReleased', heldTip.x, heldTip.y)
await sleep(650)
const liveAfter = await livePx()
check('the readout goes when the hand lifts', liveAfter === 0, `${liveAfter} px on the live layer`)
const three = await strokes()
check('...and the stroke stays', three.length === 3, `${three.length} strokes`)

/* --------------------------- 6. the two knobs ----------------------------- */

const before = await edge()
const moveKnob = await cdp.box(`document.querySelectorAll('.ruler-handle')[0]`)
await cdp.mouse('mousePressed', moveKnob.x, moveKnob.y)
for (let i = 1; i <= 10; i++) {
  await cdp.mouse('mouseMoved', moveKnob.x - (40 * i) / 10, moveKnob.y + (60 * i) / 10)
  await sleep(18)
}
await cdp.mouse('mouseReleased', moveKnob.x - 40, moveKnob.y + 60)
await sleep(300)
const moved = await edge()
check(
  'the left knob slides the edge about',
  Math.abs(moved.x - before.x + 40 / before.view.scale) < 3 && Math.abs(moved.y - before.y - 60 / before.view.scale) < 3,
  `${(moved.x - before.x).toFixed(0)}, ${(moved.y - before.y).toFixed(0)} page units`,
)
check('...and the angle is unchanged', Math.abs(moved.angle - before.angle) < 0.001)

// turn it: drag the far knob round the origin. A free angle is a whole degree; a drag that
// lands near a 15° mark is taken by the magnet.
const turnTo = async (deg) => {
  const knob = await cdp.box(`document.querySelectorAll('.ruler-handle')[1]`)
  const origin = await edge()
  const pc = client(origin.view, origin.x, origin.y)
  await cdp.mouse('mousePressed', knob.x, knob.y)
  for (let i = 1; i <= 12; i++) {
    const a = ((deg * Math.PI) / 180) * (i / 12)
    await cdp.mouse('mouseMoved', pc.x + Math.cos(a) * 250, pc.y + Math.sin(a) * 250)
    await sleep(20)
  }
  await cdp.mouse('mouseReleased', pc.x + Math.cos((deg * Math.PI) / 180) * 250, pc.y + Math.sin((deg * Math.PI) / 180) * 250)
  await sleep(320)
  return edge()
}
const turned = await turnTo(40)
check('the far knob turns it to a whole degree', Math.abs((turned.angle * 180) / Math.PI - 40) < 0.4, `${((turned.angle * 180) / Math.PI).toFixed(2)}°`)
const magnet = await turnTo(13)
check('...and a drag near 15° is taken by the magnet', Math.abs((magnet.angle * 180) / Math.PI - 15) < 0.4, `${((magnet.angle * 180) / Math.PI).toFixed(2)}°`)
await cdp.shot('73-ruler-turned')

// a stroke drawn along the turned edge is straight at its angle
const alongTurned = []
for (let i = 0; i <= 10; i++) alongTurned.push(onEdge(magnet.view, magnet, magnet.angle, 40 + (240 * i) / 10, i === 0 ? 2 : i % 2 ? 55 : 12))
await penStroke(alongTurned)
const turnedStroke = (await strokes()).at(-1)
const s3 = stretch(turnedStroke.points, { x: magnet.x, y: magnet.y }, magnet.angle)
const a0 = turnedStroke.points[0]
const a1 = turnedStroke.points.at(-1)
const drawnAngle = Math.atan2(a1[1] - a0[1], a1[0] - a0[0])
check('a stroke along the turned edge follows it', Math.abs(drawnAngle - magnet.angle) < 0.02, `${((drawnAngle * 180) / Math.PI).toFixed(1)}° vs ${((magnet.angle * 180) / Math.PI).toFixed(1)}°`)
check('...and is just as straight', Math.abs(s3.acrossMax - s3.acrossMin) < 2 && Math.abs(s3.acrossMin + 4) < 1.2, `across ${s3.acrossMin.toFixed(2)}..${s3.acrossMax.toFixed(2)}`)
check('...as long as it was drawn', Math.abs(s3.alongMax - s3.alongMin - 240) < 30, `${(s3.alongMax - s3.alongMin).toFixed(1)} units`)

/* ------------------------------- 7. the units ------------------------------ */

const labelCount = () => cdp.eval(`document.querySelectorAll('.ruler-num').length`)
check('the rule is metric as it lies', (await labelCount()) === 16)
await cdp.clickText('Inches and sixteenths')
const inch = JSON.parse(await cdp.eval(`JSON.stringify({ n: document.querySelectorAll('.ruler-num').length, last: [...document.querySelectorAll('.ruler-num')].at(-1).textContent, seg: document.querySelectorAll('.seg')[1]?.querySelector('.seg-btn.active')?.textContent })`))
check('switching to inches re-marks it, in inches', inch.n === 6 && inch.last === '5' && inch.seg === 'inch', `${inch.n} numbers, last ${inch.last}`)
await cdp.clickText('Millimetres and centimetres')
check('...and back to millimetres', (await labelCount()) === 16)

/* ----------------------------- 8. the protractor --------------------------- */

await cdp.clickText('A protractor for angles')
const disc = await edge()
const ratio = disc.faceAttr.h / disc.faceAttr.w
check('the protractor is a half disc, not a rule', ratio > 0.4 && ratio < 0.6, `${ratio.toFixed(2)} tall for its width`)
check('...marked in degrees', (await cdp.eval(`document.querySelectorAll('.ruler-num').length`)) === 19)
check(
  '...with its centre on the page',
  disc.x - M.radius >= -0.5 && disc.x + M.radius <= disc.view.pw + 0.5 && disc.y + M.radius <= disc.view.ph + 0.5,
  `${disc.x.toFixed(0)}, ${disc.y.toFixed(0)} of ${disc.view.pw}×${disc.view.ph}`,
)
await cdp.shot('74-protractor')

// its baseline is an edge like the rule's: draw along it
const baseline = []
for (let i = 0; i <= 12; i++) baseline.push(onEdge(disc.view, disc, disc.angle, 60 + (240 * i) / 12, i === 0 ? 1 : i % 2 ? 50 : 10))
await penStroke(baseline)
const baseStroke = (await strokes()).at(-1)
const s4 = stretch(baseStroke.points, { x: disc.x, y: disc.y }, disc.angle)
check('a stroke along the protractor\'s baseline is locked to it', Math.abs(s4.acrossMax - s4.acrossMin) < 2 && Math.abs(s4.acrossMin + 4) < 1.2, `across ${s4.acrossMin.toFixed(2)}..${s4.acrossMax.toFixed(2)}`)
check('...and runs the length it was drawn', Math.abs(s4.alongMax - s4.alongMin - 240) < 30, `${(s4.alongMax - s4.alongMin).toFixed(1)} units`)

await cdp.clickText('A ruler for straight lines and lengths')
const back = await edge()
check('back to the rule', back.faceAttr.h / back.faceAttr.w < 0.15, `${(back.faceAttr.h / back.faceAttr.w).toFixed(2)}`)

/* ------------------------- 9. it is where it was left ---------------------- */

const left = await edge()
const presets = await cdp.eval(`localStorage.getItem('inknote.presets') || ''`)
check('the edge\'s placement is remembered', /"ruler":\{[^}]*"x":/.test(presets), presets.slice(0, 90))

await cdp.send('Page.reload')
await sleep(2200)
for (let i = 0; i < 40 && !(await cdp.eval(`!!document.querySelector('.page-view')`)); i++) await sleep(250)
await sleep(800)
check('a reload starts with the edge off the page', (await cdp.eval(`!document.querySelector('.ruler-overlay')`)) === true)
await cdp.key('r')
const restored = await edge()
check(
  'one keypress puts it back where it was left',
  restored.present && Math.abs(restored.x - left.x) < 2 && Math.abs(restored.y - left.y) < 2 && Math.abs(restored.angle - left.angle) < 0.01,
  `${restored.x?.toFixed(0)}, ${restored.y?.toFixed(0)} @ ${((restored.angle * 180) / Math.PI).toFixed(1)}°`,
)
check('...with its options', (await cdp.eval(`document.querySelectorAll('.seg-btn').length`)) === 4)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' | '))

/* ------------------------------ 10. cleaning up ---------------------------- */

// leave the edge off the page: other suites draw all over it and must never meet a ruler
await cdp.key('r')
check('the profile is left with the edge off the page', (await cdp.eval(`!document.querySelector('.ruler-overlay')`)) === true)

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
