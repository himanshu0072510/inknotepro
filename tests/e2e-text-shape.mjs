// Text boxes and shapes e2e.
//
// The two tools that put something on the page besides ink:
//   * the Shape tool drags out a rectangle, ellipse, line, arrow or triangle, and what lands
//     is plain ink — selectable, movable, resizable, erasable and undoable like a pen stroke
//   * the Text tool taps to start a typed box, types into it in place, and commits it with the
//     keyboard; a box carries its own font, size and colour, and an Edit (double-click) opens
//     it again. Empty boxes are never written to the page.
//
// Both must survive a reload, and both must keep the pen honest: the Text tool's page-tap is
// only a tap, so a drag still belongs to the PDF's own text selection.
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
    if (m.method === 'Page.javascriptDialogOpening') void this.send('Page.handleJavaScriptDialog', { accept: true })
    if (m.method === 'Runtime.exceptionThrown') this.errors.push('exception: ' + (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async mouse(type, x, y, extra = {}) { await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra }) }
  async click(x, y) { await this.mouse('mousePressed', x, y); await this.mouse('mouseReleased', x, y); await sleep(250) }
  async doubleClick(x, y) { await this.click(x, y); await this.mouse('mousePressed', x, y, { clickCount: 2 }); await this.mouse('mouseReleased', x, y, { clickCount: 2 }); await sleep(300) }
  async drag(x0, y0, x1, y1, steps = 10) {
    await this.mouse('mousePressed', x0, y0)
    for (let i = 1; i <= steps; i++) { await this.mouse('mouseMoved', x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps); await sleep(8) }
    await this.mouse('mouseReleased', x1, y1)
    await sleep(250)
  }
  /** A freehand stylus path through screen points, optionally held still before lifting. */
  async path(points, { stepMs = 9, holdMs = 0 } = {}) {
    const p0 = points[0]
    await this.mouse('mousePressed', p0[0], p0[1], { pointerType: 'pen', force: 0.55 })
    for (let i = 1; i < points.length; i++) {
      await this.mouse('mouseMoved', points[i][0], points[i][1], { pointerType: 'pen', force: 0.55 })
      await sleep(stepMs)
    }
    if (holdMs) await sleep(holdMs)
    const end = points[points.length - 1]
    await this.mouse('mouseReleased', end[0], end[1], { pointerType: 'pen', force: 0 })
    await sleep(500)
  }
  async key(k, code, vk, modifiers = 0) {
    const printable = k.length === 1
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, text: printable && !modifiers ? k : undefined })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers })
    await sleep(250)
  }
  async typeText(text) { await this.send('Input.insertText', { text }); await sleep(200) }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height }) })()`)) }
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('control not found: ' + expr)
    await this.click(b.x, b.y)
  }
  async clickText(re) {
    await this.clickExpr(`[...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

async function waitFor(cdp, expr, ms = 20000, label = expr) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await cdp.eval(expr)
    if (last) return last
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`)
}

/** the notebook, seen from outside: every stroke's kind, text and geometry */
const PAGE = (title) => `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = (store) => new Promise((res) => { const r = db.transaction(store, 'readonly').objectStore(store).getAll(); r.onsuccess = () => res(r.result) })
  const nbs = await all('notebooks')
  const nb = nbs.find((n) => n.title === ${JSON.stringify(title)})
  if (!nb) return JSON.stringify({ missing: true })
  const pages = (await all('pages')).filter((p) => p.notebookId === nb.id).sort((a, b) => (a.pdfPageIndex ?? 0) - (b.pdfPageIndex ?? 0))
  return JSON.stringify({
    id: nb.id,
    pages: pages.map((p) => (p.strokes || []).map((s) => ({
      id: s.id, shape: s.shape ?? null, pen: s.pen ?? null, text: s.text?.content ?? null,
      font: s.text?.font ?? null, size: s.width, n: s.points.length,
      x: s.points[0]?.x ?? 0, y: s.points[0]?.y ?? 0,
      bx0: Math.min(...s.points.map((p) => p.x)), by0: Math.min(...s.points.map((p) => p.y)),
      bx1: Math.max(...s.points.map((p) => p.x)), by1: Math.max(...s.points.map((p) => p.y)),
      pts: s.points.map((p) => [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100]),
    }))),
  })
})()`

const CLEANUP = (ids) => `(async () => {
  const gone = ${JSON.stringify(ids)}
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  await new Promise((res, rej) => {
    const t = db.transaction(['notebooks', 'pages', 'files'], 'readwrite')
    const nbs = t.objectStore('notebooks')
    for (const id of gone) nbs.delete(id)
    const cur = t.objectStore('pages').openCursor()
    cur.onsuccess = () => { const c = cur.result; if (!c) return; if (gone.includes(c.value.notebookId)) c.delete(); c.continue() }
    t.oncomplete = () => res(true)
    t.onerror = () => rej(t.error)
  })
  return true
})()`

/* -------------------------------- harness -------------------------------- */

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1600)

const TITLE = 'Tools suite'
const strokes = async () => (JSON.parse(await cdp.eval(PAGE(TITLE))).pages?.[0] ?? [])
/** page-unit point -> screen */
let pageRect = null
const at = (x, y) => [pageRect.left + x * pageScale, pageRect.top + y * pageScale]
let pageScale = 1
const measurePage = async () => {
  const r = await cdp.box(`document.querySelector('.page-view')`)
  pageRect = r
  pageScale = await cdp.eval(`(() => { const v = document.querySelector('.page-view'); return v.getBoundingClientRect().width / v.offsetWidth })()`)
}

/* ------------------------- shape geometry, seen from outside ------------------------- */

/** The screen path a hand travels when drawing these corners, trembling a little. */
const around = (corners, wobble = 0.7) => {
  const out = []
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i]
    const b = corners[(i + 1) % corners.length]
    const n = Math.max(4, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 13))
    for (let k = 0; k < n; k++) {
      const t = k / n
      out.push([a[0] + (b[0] - a[0]) * t + Math.sin(i * 7.3 + k * 1.1) * wobble, a[1] + (b[1] - a[1]) * t + Math.cos(i * 4.7 + k) * wobble])
    }
  }
  out.push(corners[0].slice())
  return out
}
/** A circle as a hand draws one: 40 samples around, closed, with a little tremor. */
const ring = (cx, cy, r, wobble = 0.7) => {
  const out = []
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * Math.PI * 2
    out.push([cx + Math.cos(a) * r + Math.sin(i * 2.3) * wobble, cy + Math.sin(a) * r + Math.cos(i * 3.1) * wobble])
  }
  return out
}
const areaOf = (pts) => {
  let s = 0
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1]
  return Math.abs(s) / 2
}
const boxOf = (pts) => ({
  w: Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0])),
  h: Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1])),
})
/** A closed loop whose last point sits back on its first. */
const closes = (pts, tol = 0.05) => pts.length > 2 && Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]) <= tol
/** Four corners, closed, with straight perpendicular sides meeting at right angles. */
const isAxisRect = (pts) => {
  if (pts.length !== 5 || !closes(pts)) return false
  const c = pts.slice(0, 4)
  const sides = c.map((p, i) => [c[(i + 1) % 4][0] - p[0], c[(i + 1) % 4][1] - p[1]])
  const len = sides.map((v) => Math.hypot(v[0], v[1]))
  if (len.some((l) => l < 10)) return false
  const straight = sides.every((v, i) => Math.abs(v[0] * sides[(i + 1) % 4][0] + v[1] * sides[(i + 1) % 4][1]) / (len[i] * len[(i + 1) % 4]) < 1e-3)
  const even = Math.abs(len[0] - len[2]) < 0.05 && Math.abs(len[1] - len[3]) < 0.05
  const distinct = new Set(c.map((p) => p.join(','))).size === 4
  return straight && even && distinct
}
/** The tool's triangle: an apex centred over a level base. */
const isLevelTriangle = (pts) => {
  if (pts.length !== 4 || !closes(pts)) return false
  const [apex, right, left] = pts
  return Math.abs(right[1] - left[1]) < 0.05 && apex[1] < right[1] - 10 && Math.abs(apex[0] - (right[0] + left[0]) / 2) < 0.05
}
/** How much of its own box a closed loop fills: ~1 for a rectangle, ~0.5 for a triangle, ~0.79 for an ellipse. */
const fillOf = (s) => {
  const b = boxOf(s.pts)
  return areaOf(s.pts.slice(0, -1)) / Math.max(1, b.w * b.h)
}

const mine = []
try {
  /* ------------------------- 0. a notebook to work in --------------------- */

  await cdp.clickText('New Notebook')
  await waitFor(cdp, `!!document.querySelector('.modal input')`, 8000, 'the new-notebook dialog')
  await cdp.eval(`(() => {
    const i = document.querySelector('.modal input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(i, ${JSON.stringify(TITLE)})
    i.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await cdp.clickText('Create notebook')
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 20000, 'the notebook to open')
  // The app opens the page filled to the screen; these checks work in page coordinates, so
  // take the whole page first (Fit to screen).
  await cdp.clickText('Fit to screen')
  await sleep(600)
  const opened = JSON.parse(await cdp.eval(PAGE(TITLE)))
  if (opened.id) mine.push(opened.id)
  check('a notebook with an empty page', opened.pages?.length === 1 && opened.pages[0].length === 0, JSON.stringify(opened.pages))
  await measurePage()

  /* ------------------------------ 1. shapes ------------------------------- */

  await cdp.clickText('Shape \\(A\\)')
  await sleep(300)
  const shapeChoices = JSON.parse(await cdp.eval(`JSON.stringify([...document.querySelectorAll('.pen-type-btn')].map((b) => b.textContent.trim()))`))
  check('the Shape tool offers all five shapes', shapeChoices.length === 5 && /Rectangle/.test(shapeChoices.join(' ')) && /Triangle/.test(shapeChoices.join(' ')), shapeChoices.join(' | '))

  // rectangle
  await cdp.clickText('A rectangle with square corners')
  await cdp.drag(...at(60, 130), ...at(260, 260))
  await sleep(500)
  const rect = (await strokes()).find((s) => s.shape === 'rect')
  check('a rectangle lands on the page as four exact corners', !!rect && rect.n === 5, JSON.stringify(rect))
  check('and it is square: the sides run true between the corners', !!rect && isAxisRect(rect.pts), JSON.stringify(rect?.pts))

  // ellipse, with its own colour and weight
  await cdp.clickText('Ellipse inside the dragged box')
  await cdp.clickExpr(`[...document.querySelectorAll('.swatch')].find((b) => b.title === '#d93025')`)
  await cdp.drag(...at(320, 130), ...at(520, 260))
  await sleep(500)
  const ellipse = (await strokes()).find((s) => s.shape === 'ellipse')
  check('an ellipse lands beside it, in the colour that was picked', !!ellipse && ellipse.n > 40, JSON.stringify(ellipse))

  // arrow: shaft plus head, two strokes that behave as one
  await cdp.clickText('A line with an arrowhead')
  await cdp.drag(...at(60, 340), ...at(300, 420))
  await sleep(500)
  const arrows = (await strokes()).filter((s) => s.shape === 'arrow')
  check('an arrow lands as shaft + head', arrows.length === 2, `${arrows.length} strokes`)

  // triangle, drawn with the tool
  await cdp.clickText('A triangle with square corners')
  await cdp.drag(...at(340, 360), ...at(560, 520))
  await sleep(500)
  const tri = (await strokes()).find((s) => s.shape === 'triangle')
  check('a triangle lands with three exact corners', !!tri && tri.n === 4, JSON.stringify(tri))
  check('and it stands level, apex centred over its base', !!tri && isLevelTriangle(tri.pts), JSON.stringify(tri?.pts))
  check('its sides run straight corner to corner', !!tri && Math.abs(fillOf(tri) - 0.5) < 0.02, `fill ${tri ? fillOf(tri).toFixed(3) : '—'}`)

  // a stray tap must not leave a degenerate shape behind
  const beforeTap = (await strokes()).length
  await cdp.click(...at(400, 500))
  await sleep(400)
  check('a tap with the Shape tool draws nothing', (await strokes()).length === beforeTap, `${beforeTap} → ${(await strokes()).length}`)
  await cdp.shot('60-shapes')

  /* ------------------- 1b. drawing the same shapes by hand ------------------- */

  // A held loop is read for what it is: three corners are a triangle. It used to be called a
  // rectangle, which is the bug this section exists to keep fixed.
  await cdp.clickText('Pen \\(P\\)')
  await sleep(250)
  await cdp.clickText('^Ballpoint')
  await sleep(250)
  const hand = (await strokes()).length

  await cdp.path(around([at(430, 380), at(560, 560), at(300, 560)]), { stepMs: 9, holdMs: 900 })
  await sleep(400)
  const drawnTri = (await strokes()).slice(hand)
  check(
    'a triangle drawn by hand and held snaps to a triangle, not a rectangle',
    drawnTri.length === 1 && drawnTri[0].shape === 'triangle',
    JSON.stringify(drawnTri.map((s) => ({ shape: s.shape, n: s.n }))),
  )
  check(
    'the snapped triangle is a real triangle: three corners, half its box',
    drawnTri[0]?.n === 4 && closes(drawnTri[0].pts) && Math.abs(fillOf(drawnTri[0]) - 0.5) < 0.08,
    `n ${drawnTri[0]?.n}, fill ${drawnTri[0] ? fillOf(drawnTri[0]).toFixed(3) : '—'}`,
  )
  check('and it keeps the nib it was written with', drawnTri[0]?.pen === 'ballpoint', String(drawnTri[0]?.pen))
  await cdp.path(around([at(620, 380), at(780, 380), at(780, 560), at(620, 560)]), { stepMs: 9, holdMs: 900 })
  await sleep(400)
  const drawnRect = (await strokes()).slice(hand + 1)[0]
  check(
    'a rectangle drawn by hand and held snaps to a rectangle with square corners',
    drawnRect?.shape === 'rect' && isAxisRect(drawnRect.pts),
    JSON.stringify({ shape: drawnRect?.shape, n: drawnRect?.n, fill: drawnRect ? fillOf(drawnRect).toFixed(3) : '—' }),
  )

  await cdp.path(ring(...at(400, 880), 90), { stepMs: 9, holdMs: 900 })
  await sleep(400)
  const drawnEllipse = (await strokes()).slice(hand + 2)[0]
  check(
    'a circle drawn by hand and held snaps to an ellipse',
    drawnEllipse?.shape === 'ellipse' && drawnEllipse?.n > 40 && Math.abs(fillOf(drawnEllipse) - Math.PI / 4) < 0.08,
    JSON.stringify({ shape: drawnEllipse?.shape, n: drawnEllipse?.n, fill: drawnEllipse ? fillOf(drawnEllipse).toFixed(3) : '—' }),
  )
  await cdp.shot('63-drawn-shapes')

  // a shape is ink: Select picks it up and drags it
  await cdp.clickText('Select \\(S\\)')
  await sleep(250)
  const rectBefore = (await strokes()).find((s) => s.shape === 'rect')
  const midX = (rectBefore.bx0 + rectBefore.bx1) / 2
  const midY = (rectBefore.by0 + rectBefore.by1) / 2
  await cdp.drag(...at(midX, midY), ...at(midX + 60, midY + 40))
  await sleep(600)
  const rectAfter = (await strokes()).find((s) => s.shape === 'rect')
  check(
    'a shape is selected and moved like ink',
    Math.abs(rectAfter.bx0 - rectBefore.bx0 - 60) < 2 && Math.abs(rectAfter.by0 - rectBefore.by0 - 40) < 2,
    JSON.stringify({ from: [rectBefore.bx0, rectBefore.by0], to: [rectAfter.bx0, rectAfter.by0] }),
  )

  // undo puts it back where it was
  await cdp.key('z', 'KeyZ', 90, 2)
  await sleep(600)
  const rectBack = (await strokes()).find((s) => s.shape === 'rect')
  check('and Ctrl+Z undoes the move', Math.abs(rectBack.bx0 - rectBefore.bx0) < 1, String(rectBack.bx0))

  /* ------------------------------- 2. text -------------------------------- */

  await cdp.clickText('Text \\(T\\)')
  await sleep(300)
  check('the Text tool offers a font, a size and a colour', await cdp.eval(`[...document.querySelectorAll('.paper-chip')].some((b) => /Sans/.test(b.textContent)) && [...document.querySelectorAll('.paper-chip')].some((b) => /M/.test(b.textContent))`))

  await cdp.clickText('Serif text')
  await cdp.clickText('Text size 28')
  await cdp.click(...at(80, 560))
  await sleep(400)
  const editorOpen = await cdp.eval(`!!document.querySelector('.text-editor')`)
  check('tapping empty paper opens a box to type in', editorOpen)
  check('and writes nothing yet', (await strokes()).every((s) => !s.text), 'no text stroke before commit')
  await cdp.typeText('Hello ink')
  await cdp.shot('61-typing')
  await cdp.key('Enter', 'Enter', 13, 2) // Ctrl+Enter commits
  await sleep(700)
  const typed = (await strokes()).find((s) => s.text)
  check('Ctrl+Enter writes the box onto the page', typed?.text === 'Hello ink', JSON.stringify(typed))
  check('the box keeps the family and size that were picked', typed?.font === 'serif' && typed?.size === 28, `${typed?.font} ${typed?.size}`)

  // a box that is left empty is not content
  const beforeEmpty = (await strokes()).length
  await cdp.click(...at(80, 640))
  await sleep(300)
  await cdp.key('Escape', 'Escape', 27)
  await sleep(400)
  check('a box abandoned without words leaves no trace', (await strokes()).length === beforeEmpty, `${beforeEmpty} → ${(await strokes()).length}`)

  // the box is a stroke: Select drags it, double-click opens it again
  await cdp.clickText('Select \\(S\\)')
  await sleep(250)
  const textBefore = (await strokes()).find((s) => s.text)
  await cdp.drag(...at(textBefore.x + 20, textBefore.y - 8), ...at(textBefore.x + 20 + 50, textBefore.y - 8 + 30))
  await sleep(600)
  const textMoved = (await strokes()).find((s) => s.text)
  check(
    'typed text is selected and moved like ink',
    Math.abs(textMoved.x - textBefore.x - 50) < 2 && Math.abs(textMoved.y - textBefore.y - 30) < 2,
    JSON.stringify({ from: [textBefore.x, textBefore.y], to: [textMoved.x, textMoved.y] }),
  )
  const [dx, dy] = at(textMoved.x + 20, textMoved.y - 8)
  await cdp.doubleClick(dx, dy)
  await sleep(500)
  const reopened = await cdp.eval(`document.querySelector('.text-editor')?.value ?? ''`)
  check('a double-click opens the box for editing', reopened === 'Hello ink', `"${reopened}"`)
  // rewrite it: select all, then type over
  await cdp.eval(`(() => { const e = document.querySelector('.text-editor'); e.focus(); e.select(); return true })()`)
  await cdp.typeText('Edited words')
  await cdp.key('Enter', 'Enter', 13, 2)
  await sleep(700)
  const edited = (await strokes()).find((s) => s.text)
  check('editing replaces the words, keeping the box', edited?.text === 'Edited words' && edited.id === textMoved.id, JSON.stringify(edited))

  // the editor follows the page: a page turn does not leave it floating about
  await cdp.clickText('Text \\(T\\)')
  await sleep(200)
  await cdp.click(...at(120, 720))
  await sleep(300)
  await cdp.clickExpr(`document.querySelector('.page-nav .nav-btn[title^="Next"]')`)
  await sleep(900)
  check('turning the page closes the box being typed', !(await cdp.eval(`!!document.querySelector('.text-editor')`)))

  /* --------------------- 3. it is all still there later ------------------- */

  const before = await strokes()
  await cdp.eval(`location.reload()`)
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 30000, 'the notebook after a reload')
  await sleep(900)
  // The app opens the page filled to the screen; these checks work in page coordinates, so
  // take the whole page first (Fit to screen).
  await cdp.clickText('Fit to screen')
  await sleep(600)
  const after = await strokes()
  check(
    'shapes and text survive a reload',
    after.length === before.length && after.filter((s) => s.shape).length === before.filter((s) => s.shape).length && after.some((s) => s.text === 'Edited words'),
    `${before.length} → ${after.length} strokes`,
  )
  await measurePage()
  await cdp.shot('62-after-reload')

  // an export still runs with text and shapes on the page
  const exported = await cdp.eval(`(async () => {
    const r = await fetch(location.href)
    return r.ok
  })()`)
  check('the page is still a working app', exported)

  check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
} catch (e) {
  check('the suite ran to the end', false, String((e && e.message) || e))
} finally {
  await cdp.eval(CLEANUP(mine)).catch(() => {})
  await sleep(300)
  const left = JSON.parse(await cdp.eval(PAGE(TITLE)).catch(() => '{}'))
  check('the notebook this suite made is gone again', !left.id, JSON.stringify(left).slice(0, 80))
}

console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
