// Ink quality suite: proves strokes are laid down seamlessly (no light "patches"
// inside a stroke) and that the eight nib profiles render distinctly — that the picker reads
// as a shelf of real pens rather than one pen with eight icons.
//
// The A/B is self-contained: the same synthetic stylus samples are rendered twice —
// once with the shipped renderer (one path per stroke) and once with the legacy
// live-layer technique (one filled ribbon per pointer pair, which is what produced
// antialiased seams inside handwriting). Both are measured against the analytic
// envelope of their own geometry, so the comparison is fair without stashing code.
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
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
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, timeout: 120000 }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async pen(type, x, y, force = 0.6) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  async click(x, y) { await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }); await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }) }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`)) }
  async clickText(re) {
    const b = await this.box(`[...document.querySelectorAll('button')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('button not found: ' + re)
    await this.click(b.x, b.y)
    await sleep(200)
  }
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('control not found: ' + expr)
    await this.click(b.x, b.y)
    await sleep(200)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
// a fresh tab is not always the focused one in a long-lived browser: without this the
// page produces no frames, so requestAnimationFrame-driven paths and screenshots stall
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
// match the tablet: DPR 2 so seam metrics are measured at device resolution
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: true })
await sleep(1800)

/* ------------------------------------------------------------------ *
 * 1. renderer-level measurements (pure, off-screen)
 * ------------------------------------------------------------------ */

const HARNESS = `(async () => {
  const R = await import('/src/ink/render.ts')
  const S = await import('/src/ink/smooth.ts')
  const W = 460
  const H = 220

  // Cursive-style sweep with digitizer jitter and pressure/velocity modulation
  // (including spikes, which is what real stylus streams look like).
  function samples(n, stride) {
    let s = 12345
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)
    const out = []
    for (let i = 0; i < n; i += stride) {
      const t = i / (n - 1)
      const x = 26 + t * 400
      const y = 108 + Math.sin(t * Math.PI * 2.7) * 44 + (rnd() - 0.5) * 1.7
      const base = 0.8 + Math.sin(t * Math.PI) * 0.5
      const spike = rnd() < 0.2 ? 0.35 + rnd() * 0.9 : 1
      out.push({ x, y, w: Math.max(0.4, Math.min(1.6, base * spike)) })
    }
    return out
  }

  function canvasFor() {
    const cv = document.createElement('canvas')
    cv.width = W
    cv.height = H
    return cv
  }

  // The exact renderer that shipped before this revision: one filled ribbon per pointer
  // pair, with the end caps wound against the outline (which punched a translucent notch
  // into every joint) and no smoothing.
  function legacyPolygonPath(pts, baseWidth) {
    const path = new Path2D()
    const n = pts.length
    if (n === 1) {
      path.arc(pts[0].x, pts[0].y, Math.max((baseWidth * pts[0].w) / 2, 0.4), 0, Math.PI * 2)
      return path
    }
    const half = pts.map((p) => (baseWidth * p.w) / 2)
    const left = []
    const right = []
    for (let i = 0; i < n; i++) {
      const a = pts[Math.max(0, i - 1)]
      const b = pts[Math.min(n - 1, i + 1)]
      let dx = b.x - a.x
      let dy = b.y - a.y
      const L = Math.hypot(dx, dy) || 1
      dx /= L
      dy /= L
      left.push({ x: pts[i].x - dy * half[i], y: pts[i].y + dx * half[i] })
      right.push({ x: pts[i].x + dy * half[i], y: pts[i].y - dx * half[i] })
    }
    path.moveTo(left[0].x, left[0].y)
    for (let i = 1; i < n; i++) path.lineTo(left[i].x, left[i].y)
    for (let i = n - 1; i >= 0; i--) path.lineTo(right[i].x, right[i].y)
    path.closePath()
    path.moveTo(pts[0].x + half[0], pts[0].y)
    path.arc(pts[0].x, pts[0].y, Math.max(half[0], 0.4), 0, Math.PI * 2)
    const e = n - 1
    path.moveTo(pts[e].x + half[e], pts[e].y)
    path.arc(pts[e].x, pts[e].y, Math.max(half[e], 0.4), 0, Math.PI * 2)
    return path
  }

  // Legacy live-layer technique: one filled ribbon + caps per pointer pair.
  function drawLegacy(points, baseWidth) {
    const cv = canvasFor()
    const ctx = cv.getContext('2d')
    ctx.fillStyle = '#111111'
    for (let i = 1; i < points.length; i++) ctx.fill(legacyPolygonPath([points[i - 1], points[i]], baseWidth))
    return cv
  }

  function drawModern(points, baseWidth, pen) {
    const cv = canvasFor()
    const ctx = cv.getContext('2d')
    R.drawStroke(ctx, { id: 't', tool: 'pen', color: '#111111', width: baseWidth, pen, points })
    return cv
  }

  /** signed slack to the ideal swept envelope: <= 0 means "should be solid ink" */
  function slack(pts, baseWidth, cx, cy) {
    let best = Infinity
    let localHw = Infinity
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]
      const b = pts[i]
      const vx = b.x - a.x
      const vy = b.y - a.y
      const L2 = vx * vx + vy * vy || 1e-6
      let u = ((cx - a.x) * vx + (cy - a.y) * vy) / L2
      u = u < 0 ? 0 : u > 1 ? 1 : u
      const d = Math.hypot(cx - (a.x + vx * u), cy - (a.y + vy * u))
      const hw = (baseWidth * (a.w + (b.w - a.w) * u)) / 2
      const s = d - hw
      if (s < best) {
        best = s
        localHw = hw
      }
    }
    return { slack: best, hw: localHw }
  }

  // A pixel counts as "interior" only when it is clear of the antialiased fringe and the
  // stroke is genuinely thicker than a hairline there — otherwise partial alpha is normal.
  const gateCore = { minHw: 2, fringe: 0.8 }
  const gateAny = { minHw: 0, fringe: 0.8 }

  function metrics(cv, geo, gate) {
    const ctx = cv.getContext('2d')
    const data = ctx.getImageData(0, 0, cv.width, cv.height).data
    let area = 0
    let core = 0
    let deficit = 0
    let lost = 0
    let minAlpha = 255
    for (let py = 0; py < cv.height; py++) {
      for (let px = 0; px < cv.width; px++) {
        const a = data[(py * cv.width + px) * 4 + 3]
        if (a > 40) area++
        const s = slack(geo.points, geo.width, px + 0.5, py + 0.5)
        if (s.hw >= gate.minHw && s.slack <= -gate.fringe) {
          core++
          if (a < minAlpha) minAlpha = a
          if (a < 250) {
            deficit++
            lost += 250 - a
          }
        }
      }
    }
    return { area, core, deficit, lost, minAlpha: core ? minAlpha : 0 }
  }

  const baseWidth = 4.5
  const dense = samples(240, 1)
  const sparse = samples(240, 4)
  const geo = (points, pen, width) => R.strokeRenderGeometry({ id: 'g', tool: 'pen', color: '#000', width: width ?? baseWidth, pen, points })

  const denseModern = {
    core: metrics(drawModern(dense, baseWidth, 'ballpoint'), geo(dense, 'ballpoint'), gateCore),
    any: metrics(drawModern(dense, baseWidth, 'ballpoint'), geo(dense, 'ballpoint'), gateAny),
  }
  const denseLegacy = {
    core: metrics(drawLegacy(dense, baseWidth), geo(dense, 'ballpoint'), gateCore),
    any: metrics(drawLegacy(dense, baseWidth), geo(dense, 'ballpoint'), gateAny),
  }
  const sparseModern = {
    core: metrics(drawModern(sparse, baseWidth, 'ballpoint'), geo(sparse, 'ballpoint'), gateCore),
    any: metrics(drawModern(sparse, baseWidth, 'ballpoint'), geo(sparse, 'ballpoint'), gateAny),
  }
  const sparseLegacy = {
    core: metrics(drawLegacy(sparse, baseWidth), geo(sparse, 'ballpoint'), gateCore),
    any: metrics(drawLegacy(sparse, baseWidth), geo(sparse, 'ballpoint'), gateAny),
  }

  // pen profiles on a controlled straight stroke, measured over the interior
  const NIB_IDS = ['ballpoint', 'fineliner', 'gel', 'fountain', 'calligraphy', 'marker', 'brush', 'pencil']
  const straight = []
  for (let i = 0; i < 120; i++) straight.push({ x: 30 + i * 3.3, y: 110, w: 1 })
  const profiles = {}
  for (const pen of NIB_IDS) {
    const g = geo(straight, pen, 3.2)
    const cv = drawModern(straight, 3.2, pen)
    const st = metrics(cv, g, { minHw: 1, fringe: 0.8 })
    const ctx = cv.getContext('2d')
    const data = ctx.getImageData(0, 0, cv.width, cv.height).data
    let core = 0
    let sum = 0
    let sumSq = 0
    let solid = 0
    for (let py = 0; py < cv.height; py++) {
      for (let px = 0; px < cv.width; px++) {
        const s = slack(g.points, g.width, px + 0.5, py + 0.5)
        if (s.hw < 1 || s.slack > -0.8) continue
        const i = (py * cv.width + px) * 4
        core++
        sum += data[i]
        sumSq += data[i] * data[i]
        if (data[i + 3] > 250) solid++
      }
    }
    const mean = core ? sum / core : 0
    // standard deviation of the ink tone reveals the pencil's graphite grain, which is a
    // brightness texture (alpha stays even), not a coverage one
    const toneSd = core ? Math.sqrt(Math.max(0, sumSq / core - mean * mean)) : 0
    profiles[pen] = { area: st.area, core, meanTone: mean, toneSd, solid: core ? solid / core : 0 }
  }

  // taper: thick straight stroke, measure ink thickness across it along its length
  function thickness(pen, axis = 'x') {
    const pts = []
    if (axis === 'x') for (let i = 0; i < 120; i++) pts.push({ x: 30 + i * 3.3, y: 110, w: 1 })
    else for (let i = 0; i < 130; i++) pts.push({ x: 110, y: 26 + i * 1.3, w: 1 })
    const cv = drawModern(pts, 8, pen)
    const ctx = cv.getContext('2d')
    const data = ctx.getImageData(0, 0, cv.width, cv.height).data
    const span = []
    if (axis === 'x') {
      for (let x = 0; x < cv.width; x++) {
        let n = 0
        for (let y = 0; y < cv.height; y++) if (data[(y * cv.width + x) * 4 + 3] > 128) n++
        span.push(n)
      }
    } else {
      for (let y = 0; y < cv.height; y++) {
        let n = 0
        for (let x = 0; x < cv.width; x++) if (data[(y * cv.width + x) * 4 + 3] > 128) n++
        span.push(n)
      }
    }
    const avg = (a, b) => {
      let sum = 0
      let n = 0
      for (let i = Math.round(a); i <= Math.round(b); i++) { sum += span[i]; n++ }
      return n ? sum / n : 0
    }
    const first = axis === 'x' ? 32 : 28
    const last = axis === 'x' ? 30 + 119 * 3.3 - 2 : 26 + 129 * 1.3 - 2
    const len = last - first
    return {
      head: avg(first + len * 0.04, first + len * 0.09),
      middle: avg(first + len * 0.45, first + len * 0.55),
      tail: avg(last - len * 0.09, last - len * 0.04),
    }
  }
  const taper = {}
  for (const pen of NIB_IDS) taper[pen] = thickness(pen)

  // A chisel tip reads the *direction* of travel: the line is widest across the tip and a
  // hairline along it, which no other nib does. Measured as mean ink thickness (opaque
  // pixels over the length of a straight stroke), so it holds at any angle.
  function band(pen, angleDeg) {
    const a = (angleDeg * Math.PI) / 180
    const len = 200
    const pts = []
    for (let i = 0; i <= 100; i++) {
      const t = i / 100
      pts.push({ x: 160 + Math.cos(a) * (t - 0.5) * len, y: 110 + Math.sin(a) * (t - 0.5) * len, w: 1 })
    }
    const cv = drawModern(pts, 8, pen)
    const data = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data
    let ink = 0
    for (let i = 3; i < data.length; i += 4) if (data[i] > 128) ink++
    return ink / len
  }
  const chisel = {
    along: band('calligraphy', -35),
    across: band('calligraphy', 55),
    ballpointAlong: band('ballpoint', -35),
  }

  // smoothing must not move the stroke: bbox drift of modern vs raw
  const gen = geo(dense, 'ballpoint').points
  let dx = 0
  let dy = 0
  for (let i = 0; i < dense.length; i++) {
    const j = Math.min(gen.length - 1, i)
    dx = Math.max(dx, Math.abs(gen[j].x - dense[i].x))
    dy = Math.max(dy, Math.abs(gen[j].y - dense[i].y))
  }

  // live-layer cost: a long scribble must repaint well inside a tablet frame budget.
  const long = samples(700, 1)
  const liveStroke = { id: 'perf', tool: 'pen', color: '#111111', width: 2.4, pen: 'ballpoint', points: long }
  const perfCanvas = canvasFor()
  const perfCtx = perfCanvas.getContext('2d')
  R.drawStroke(perfCtx, liveStroke) // warm up
  const t0 = performance.now()
  const REPS = 12
  for (let i = 0; i < REPS; i++) {
    perfCtx.setTransform(1, 0, 0, 1, 0, 0)
    perfCtx.clearRect(0, 0, W, H)
    R.drawStroke(perfCtx, { ...liveStroke, points: long })
  }
  const msPerRepaint = (performance.now() - t0) / REPS

  return {
    denseModern,
    denseLegacy,
    sparseModern,
    sparseLegacy,
    profiles,
    taper,
    chisel,
    drift: { dx, dy },
    perf: { msPerRepaint, points: long.length },
    geometry: { dense: dense.length, smoothed: gen.length },
    nibs: NIB_IDS,
  }
})()`

console.log('measuring renderer …')
const m = await cdp.eval(HARNESS)
console.log(JSON.stringify(m, null, 2))

/* ------------------------------------------------------------------ *
 * 2. assertions on the measurements
 * ------------------------------------------------------------------ */

const fmt = (x) => JSON.stringify(x)
const dc = m.denseModern.core
const dl = m.denseLegacy.core
const da = m.denseModern.any
const dla = m.denseLegacy.any
check(
  'dense stroke: every interior pixel is solid ink',
  dc.deficit === 0 && dc.minAlpha >= 250 && dc.core > 1000,
  `deficit=${dc.deficit}/${dc.core} interior px, min alpha=${dc.minAlpha} (legacy: deficit=${dl.deficit}/${dl.core}, min alpha=${dl.minAlpha})`,
)
check(
  'dense stroke: fix is a measured improvement over per-event ribbons',
  dl.deficit >= 20 && dl.lost > 200 && dla.deficit > da.deficit + 20,
  `light-pixel deficit ${dl.deficit} → ${dc.deficit} (whole stroke: ${dla.deficit} → ${da.deficit}), lost coverage ${dl.lost} → ${dc.lost}`,
)
const sc = m.sparseModern.core
const sl = m.sparseLegacy.core
check(
  'sparse (fast flick) stroke: still seamless',
  sc.deficit === 0 && sc.minAlpha >= 250 && sc.core > 1000 && sl.deficit > 100,
  `deficit=${sc.deficit}/${sc.core} (legacy: ${sl.deficit}/${sl.core}), min alpha=${sc.minAlpha}`,
)

const p = m.profiles
const NIB_IDS = m.nibs
check(
  'eight nibs each lay down visible ink at the same size',
  // the fineliner is a hairline on purpose: at this size it has no interior wider than the
  // antialiased fringe, so it is judged by coverage alone
  NIB_IDS.every((id) => p[id] && p[id].area > 400 && (p[id].core > 100 || p[id].area < 1000)),
  NIB_IDS.map((id) => `${id}:${p[id].area}px core ${p[id].core}`).join(' '),
)
check(
  'the shelf is ordered like a rack of pens: fineliner finest, marker broadest',
  p.fineliner.area < p.ballpoint.area * 0.8 && p.marker.area > p.ballpoint.area * 1.5 && p.marker.area > p.fountain.area,
  `fineliner ${p.fineliner.area} < ballpoint ${p.ballpoint.area} < fountain ${p.fountain.area} < marker ${p.marker.area}`,
)
check(
  'the calligraphy nib is a chisel: wide across the tip, a hairline along it',
  m.chisel.across > m.chisel.along * 2 && m.chisel.ballpointAlong > m.chisel.along * 1.5,
  `across ${m.chisel.across.toFixed(1)}px, along ${m.chisel.along.toFixed(1)}px, ballpoint along ${m.chisel.ballpointAlong.toFixed(1)}px`,
)
check(
  'brush lays down the most ink, pencil is the grainiest',
  p.brush.area > p.ballpoint.area * 1.4 &&
    p.pencil.toneSd > p.ballpoint.toneSd * 3 &&
    p.pencil.toneSd > 4 &&
    p.ballpoint.solid > 0.98,
  `brush/ballpoint area ${(p.brush.area / p.ballpoint.area).toFixed(2)}x, tone sd pencil=${p.pencil.toneSd.toFixed(1)} ballpoint=${p.ballpoint.toneSd.toFixed(1)}, solid ballpoint=${p.ballpoint.solid.toFixed(3)}`,
)
check(
  'fountain and brush taper at both ends; ballpoint stays even',
  m.taper.fountain.head < m.taper.fountain.middle * 0.9 &&
    m.taper.fountain.tail < m.taper.fountain.middle * 0.9 &&
    m.taper.brush.head < m.taper.brush.middle * 0.9 &&
    m.taper.brush.tail < m.taper.brush.middle * 0.9 &&
    m.taper.ballpoint.head > m.taper.ballpoint.middle * 0.9,
  `head/mid/tail: ${fmt(m.taper)}`,
)
check(
  'the technical nibs hold their weight end to end',
  ['fineliner', 'gel', 'calligraphy', 'marker', 'pencil'].every(
    (id) => m.taper[id].head > m.taper[id].middle * 0.85 && m.taper[id].tail > m.taper[id].middle * 0.85,
  ),
  ['fineliner', 'gel', 'calligraphy', 'marker', 'pencil'].map((id) => `${id} ${m.taper[id].head.toFixed(1)}/${m.taper[id].middle.toFixed(1)}/${m.taper[id].tail.toFixed(1)}`).join(' '),
)
check(
  'smoothing keeps the stroke where it was written',
  m.drift.dx <= 1.5 && m.drift.dy <= 1.5,
  `max drift ${m.drift.dx.toFixed(2)}, ${m.drift.dy.toFixed(2)} page units`,
)
check(
  'live repaint of a long stroke fits a sketch frame budget',
  m.perf.msPerRepaint < 8,
  `${m.perf.points} points repainted in ${m.perf.msPerRepaint.toFixed(2)} ms`,
)

/* ------------------------------------------------------------------ *
 * 3. end-to-end wiring: picker → stroke → storage
 * ------------------------------------------------------------------ */

await cdp.send('Page.reload')
await sleep(2200)
await cdp.clickText('New Notebook')
await sleep(600)
if (await cdp.eval('!!document.querySelector(".modal")')) {
  const create = await cdp.box(`[...document.querySelectorAll('.modal .pill-btn')].find((b) => /Create notebook/i.test(b.textContent))`)
  await cdp.click(create.x, create.y)
  await sleep(1600)
}
const inEditor = await cdp.eval('!!document.querySelector(".page-shadow canvas") && !!document.querySelector(".toolbar-bottom")')
check('pen picker is visible in the editor', inEditor === true)

// The app opens the page filled to the screen; the checks below work in page coordinates, so
// take the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(600)

// the pen button opens the palette of pens: one icon in the tool row, every pen behind it
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(300)
const pens = await cdp.eval('JSON.stringify([...document.querySelectorAll(".pen-palette-btn .pen-palette-name")].map((b) => b.textContent.trim()))')
check(
  'the palette offers eight pens, in order',
  JSON.parse(pens).join(',') === 'Ballpoint,Fineliner,Gel,Fountain,Calligraphy,Marker,Brush,Pencil',
  pens,
)
check(
  'the tool row carries one pen icon, not a shelf of eight',
  await cdp.eval(`(() => {
    const shelf = document.querySelectorAll('.pen-types .nib-chip').length
    const icons = [...document.querySelectorAll('.tool-btn')].filter((b) => /^Pen/.test(b.getAttribute('title') || '')).length
    return shelf === 0 && icons === 1
  })()`),
  await cdp.eval(`JSON.stringify({ shelf: document.querySelectorAll('.nib-chip').length, name: document.querySelector('.nib-name')?.textContent })`),
)
check(
  'the palette says what each pen is, and names the pen in hand',
  await cdp.eval(`[...document.querySelectorAll('.pen-palette-btn')].every((b) => (b.textContent || '').length > 12) && !!document.querySelector('.nib-name')?.textContent`),
  await cdp.eval(`JSON.stringify({ row: document.querySelector('.nib-name')?.textContent, h: Math.round(document.querySelector('.toolbar-bottom').getBoundingClientRect().height) })`),
)

await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Brush/.test(b.textContent))`)
await sleep(300)
const picked = await cdp.eval('JSON.stringify({ stored: localStorage.getItem("inknote.pen"), name: document.querySelector(".nib-name")?.textContent })')
check('brush selection sticks', /brush/.test(JSON.parse(picked).stored) && JSON.parse(picked).name === 'Brush', picked)
check('the nib name follows the keyboard too', await cdp.eval(`(() => {
  const name = () => document.querySelector('.nib-name')?.textContent
  const before = name()
  const ev = (type) => window.dispatchEvent(new KeyboardEvent(type, { key: ']', code: 'BracketRight', bubbles: true }))
  ev('keydown'); ev('keyup')
  return new Promise((res) => setTimeout(() => res(before === 'Brush' && name() === 'Pencil'), 300))
})()`), '] cycles Ballpoint → Fineliner → … → Pencil')
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(250)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Brush/.test(b.textContent))`)
await sleep(300)
await cdp.shot('30-pen-picker')

// draw with the stylus using the brush
const view = await cdp.box('document.querySelector(".page-shadow canvas")')
await cdp.pen('mousePressed', view.x - view.w * 0.3, view.y - 40, 0.5)
for (let i = 1; i <= 14; i++) {
  await cdp.pen('mouseMoved', view.x - view.w * 0.3 + i * 22, view.y - 40 + Math.sin(i / 2) * 26, 0.5 + (i % 5) * 0.1)
}
await cdp.pen('mouseReleased', view.x - view.w * 0.3 + 14 * 22, view.y - 40, 0)
await sleep(900)

const stored = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const nbId = location.hash.replace('#/nb/', '')
  const page = all.find((p) => p.notebookId === nbId)
  const s = page.strokes[page.strokes.length - 1]
  return JSON.stringify({ n: page.strokes.length, tool: s.tool, pen: s.pen, pts: s.points.length, width: s.width })
})()`)
const st = JSON.parse(stored)
check('stylus stroke is stored with the chosen nib', st.n === 1 && st.tool === 'pen' && st.pen === 'brush' && st.pts > 8, stored)

const liveClear = await cdp.eval(`(() => {
  const c = document.querySelector('.page-shadow canvas[data-layer="live"]') || [...document.querySelectorAll('.page-shadow canvas')][2]
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let n = 0
  for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++
  return n
})()`)
check('live overlay is cleared once the stroke commits', liveClear === 0, `${liveClear} opaque px left`)

await cdp.shot('31-brush-stroke')
check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))

console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
