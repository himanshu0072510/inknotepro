// CDP-based end-to-end test for InkNote.
// Usage: node e2e.mjs
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9222)
const APP = 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const MD = 60

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class CDP {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    this.errors = []
    ws.onmessage = (m) => this._msg(m.data)
  }
  static async open(url) {
    const ws = new WebSocket(url)
    await new Promise((res, rej) => {
      ws.onopen = res
      ws.onerror = (e) => rej(new Error('ws error ' + (e.message || '')))
    })
    return new CDP(ws)
  }
  _msg(data) {
    const m = JSON.parse(data)
    if (m.id && this.pending.has(m.id)) {
      const { res, rej } = this.pending.get(m.id)
      this.pending.delete(m.id)
      if (m.error) rej(new Error(m.method + ' ' + JSON.stringify(m.error)))
      else res(m.result)
      return
    }
    if (m.method === 'Runtime.exceptionThrown') {
      this.errors.push('exception: ' + (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text))
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
    }
  }
  send(method, params = {}) {
    const id = ++this.seq
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result.value
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await writeFile(`${OUT}/${name}.png`, Buffer.from(r.data, 'base64'))
  }
  async mouse(type, x, y, extra = {}) {
    await this.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1,
      ...extra,
    })
  }
}

async function newTab(url) {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })
  return r.json()
}

async function clickText(cdp, re) {
  const box = await cdp.eval(`(() => {
    const rx = new RegExp(${JSON.stringify(re)}, 'i')
    const el = [...document.querySelectorAll('button,a,[role=button]')].find((e) => {
      const label = (e.getAttribute('title') || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.textContent || '')
      return rx.test(label.replace(/\\s+/g, ' ').trim()) && e.offsetParent !== null
    })
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: ((el.getAttribute('title') || '') + ' ' + (el.textContent || '')).trim().slice(0, 40) }
  })()`)
  if (!box) throw new Error('button not found: ' + re)
  await cdp.mouse('mousePressed', box.x, box.y)
  await cdp.mouse('mouseReleased', box.x, box.y)
  await sleep(250)
  return box.text
}

/** Draw a polyline of client-space points with pen pressure. */
async function draw(cdp, pts, { pointerType = 'pen', force = 0.55, holdMs = 0, stepMs = 12 } = {}) {
  const steps = []
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 3))
    for (let k = 1; k <= n; k++) steps.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n })
  }
  await cdp.mouse('mousePressed', pts[0].x, pts[0].y, { pointerType, force })
  for (const s of steps) {
    await cdp.mouse('mouseMoved', s.x, s.y, { pointerType, force })
    await sleep(stepMs)
  }
  if (holdMs) await sleep(holdMs)
  await cdp.mouse('mouseReleased', steps.length ? steps[steps.length - 1].x : pts[0].x, steps.length ? steps[steps.length - 1].y : pts[0].y, { pointerType, force })
  await sleep(120)
}

const pageState = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res, rej) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  // page ids are random, so IndexedDB key order is not page order: follow the notebook's own
  // order, and append any page the (debounced) meta does not list yet
  const byId = new Map(all.map((p) => [p.id, p]))
  const meta = nbs.find((n) => n.id === nbId)
  const listed = meta?.pageIds || []
  const inOrder = listed.map((id) => byId.get(id)).filter(Boolean)
  const extra = all.filter((p) => p.notebookId === nbId && !listed.includes(p.id))
  const ordered = inOrder.concat(extra)
  return ordered.map((p) => ({ id: p.id, strokes: p.strokes.length, pts: p.strokes.map((s) => s.points.length), tools: p.strokes.map((s) => s.tool) }))
})()`

/** State of the page the app is showing — never assume IndexedDB ordering. */
async function currentPage(cdp) {
  const st = await cdp.eval(pageState)
  const n = parseInt(await cdp.eval('document.querySelector(".page-label")?.textContent?.trim() || ""'))
  const i = Number.isFinite(n) && n > 0 ? Math.min(n - 1, st.length - 1) : 0
  return st[i] ?? { id: '', strokes: 0, pts: [], tools: [] }
}

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

const t = await newTab(APP)
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
// a fresh tab is not always the focused one in a long-lived browser: without this the
// page produces no frames, so requestAnimationFrame-driven paths and screenshots stall
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1200)


// 1. library
const libText = await cdp.eval('document.body.innerText')
check('library renders', /InkNote|notebook/i.test(libText), libText.split('\n').filter(Boolean).slice(0, 3).join(' | '))
await cdp.shot('01-library')

// 2. create notebook (modal → choose grid template → create)
await clickText(cdp, '^New notebook|New notebook')
await sleep(400)
const modalOpen = await cdp.eval('!!document.querySelector(".modal")')
check('new-notebook modal opens', modalOpen)
await cdp.shot('02-modal')
await clickText(cdp, '^Grid$')
await sleep(200)
await clickText(cdp, 'Create notebook')
await sleep(1100)
const inEditor = await cdp.eval('!!document.querySelector(".page-view")')
check('notebook editor opens', inEditor)
await cdp.shot('03-editor')

// The app opens the page filled to the screen. These checks work in page coordinates, so first
// ask for the whole page: Fit to screen (see e2e-fit.mjs for the filled layout itself).
await clickText(cdp, 'Fit to screen')
await sleep(600)

// geometry
const view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`)

// 3. draw a squiggle (S curve) with pen
const sBase = { x: view.left + view.width * 0.22, y: view.top + view.height * 0.28 }
await draw(cdp, [
  { x: sBase.x, y: sBase.y },
  { x: sBase.x + 150, y: sBase.y + 20 },
  { x: sBase.x + 150, y: sBase.y + 60 },
  { x: sBase.x + 10, y: sBase.y + 70 },
])
await sleep(900)
const p0 = await currentPage(cdp)
check('pen stroke committed', p0.strokes === 1 && p0.pts[0] > 8, `strokes=${p0.strokes} pts=${p0.pts}`)
check('autosaved to IndexedDB', p0.pts[0] > 8)
await cdp.shot('04-drawn')

// 4. draw & hold → straight line snap
const lA = { x: view.left + view.width * 0.6, y: view.top + view.height * 0.3 }
await draw(cdp, [{ x: lA.x, y: lA.y }, { x: lA.x + 180, y: lA.y + 90 }], { holdMs: 800, stepMs: 20 })
await sleep(900)
const page1 = await currentPage(cdp)
const line = page1.pts.find((n, i) => page1.tools[i] === 'pen' && n === 2)
check('draw & hold snapped a line (2-point stroke)', line !== undefined, `pts=${JSON.stringify(page1.pts)}`)
const toast4 = await cdp.eval('document.querySelector(".toast")?.textContent || ""')
check('line gesture feedback shown', /straighten/i.test(toast4), toast4)
await cdp.shot('05-line')

// 5. circle to lasso: circle the squiggle
const c = { x: sBase.x + 80, y: sBase.y + 35 }
const R = 120
const circle = []
for (let i = 0; i <= 40; i++) {
  const a = (i / 40) * Math.PI * 2
  circle.push({ x: c.x + Math.cos(a) * R, y: c.y + Math.sin(a) * R * 0.9 })
}
await draw(cdp, circle, { stepMs: 8 })
await sleep(400)
const toast5 = await cdp.eval('document.querySelector(".toast")?.textContent || ""')
const selText = await cdp.eval('document.body.innerText')
check('circle lasso selected strokes', /selected/.test(toast5) || /strokes? selected/.test(selText), `${toast5} | ${selText.split('\n').find((l) => /selected/.test(l)) || ''}`)
await cdp.shot('06-lasso')
const lassoed = await currentPage(cdp)
check('lasso did not add stray stroke', lassoed.strokes === 2, `strokes=${lassoed.strokes}`)

// 6. undo selection delete via keyboard? test delete + undo
await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
await sleep(700)
const deleted = await currentPage(cdp)
check('Delete removes selected strokes', deleted.strokes < 2, `strokes=${deleted.strokes}`)
await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
await sleep(800)
const restored = await currentPage(cdp)
check('Ctrl+Z restores the stroke', restored.strokes === 2, `strokes=${restored.strokes}`)

// 7. page manager + add page
await clickText(cdp, 'Page manager')
await sleep(500)
const thumbsOpen = await cdp.eval('!!document.querySelector(".thumbs-panel")')
check('page manager opens', thumbsOpen)
const before = await cdp.eval('document.querySelectorAll(".thumbs-list .thumb").length')
await clickText(cdp, 'Add page')
await sleep(800)
const after = await cdp.eval('document.querySelectorAll(".thumbs-list .thumb").length')
check('add page', after > before, `${before} → ${after}`)
const navLabel = await cdp.eval('document.querySelector(".page-label")?.textContent?.trim() || ""')
check('page navigation label updates', /^2 \/ 2$/.test(navLabel), navLabel)
await cdp.shot('07-pages')
await clickText(cdp, 'Page manager')
await sleep(300)

// 8. zoom controls
const z0 = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
await clickText(cdp, 'Zoom in')
await sleep(400)
const z1 = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
check('zoom in', z0 !== z1, `${z0} → ${z1}`)
await clickText(cdp, 'Fit to screen')
await sleep(400)

// 9. highlighter stroke
await clickText(cdp, 'Highlighter')
await sleep(200)
await draw(cdp, [
  { x: view.left + view.width * 0.25, y: view.top + view.height * 0.62 },
  { x: view.left + view.width * 0.75, y: view.top + view.height * 0.64 },
])
await sleep(900)
const hlPage = await currentPage(cdp)
const tools = hlPage.tools
check('highlighter commits a highlighter stroke', tools.includes('highlighter'), JSON.stringify(tools))
await cdp.shot('08-highlighter')
await clickText(cdp, '^Pen \\(P\\)$')
await sleep(250)
await clickText(cdp, '^Ballpoint')
await sleep(250)
await sleep(200)

// 10. gesture toggles: turn scribble off → scribble must NOT erase
await clickText(cdp, 'Pen gestures')
await sleep(300)
const gesturesOpen = await cdp.eval('!!document.querySelector(".popover")')
check('gesture popover opens', gesturesOpen)
await cdp.eval(`(() => { const l = [...document.querySelectorAll('.popover .check-row')].find((e) => /Scribble/.test(e.textContent)); l.querySelector('input').click(); return true })()`)
await sleep(200)
const strokesBefore = (await currentPage(cdp)).strokes
const sq = { x: view.left + view.width * 0.3, y: view.top + view.height * 0.45 }
const zig = []
for (let i = 0; i < 9; i++) zig.push({ x: sq.x + i * 14, y: sq.y + (i % 2 ? 16 : -16) })
await draw(cdp, zig, { stepMs: 8 })
await sleep(900)
const strokesAfter = (await currentPage(cdp)).strokes
check('scribble toggle OFF keeps strokes', strokesAfter === strokesBefore + 1, `${strokesBefore} → ${strokesAfter} (expect +1)`)
// re-open the popover (it closes on any outside mousedown) and re-enable scribble
await clickText(cdp, 'Pen gestures')
await sleep(300)
await cdp.eval(`(() => { const l = [...document.querySelectorAll('.popover .check-row')].find((e) => /Scribble/.test(e.textContent)); l.querySelector('input').click(); return true })()`)
await sleep(200)
await cdp.eval('document.body.click()')
await sleep(200)

// 11. scribble to erase (enabled again): scrawl over the zigzag we just made
const zigStroke = (await currentPage(cdp)).pts.length // informational
await draw(cdp, zig.slice(0, 8).concat([{ x: sq.x + 7, y: sq.y }, { x: sq.x + 60, y: sq.y }]), { stepMs: 8 })
await sleep(900)
const strokesAfter2 = (await currentPage(cdp)).strokes
const toast11 = await cdp.eval('document.querySelector(".toast")?.textContent || ""')
check('scribble to erase removes strokes', strokesAfter2 < strokesAfter, `${strokesAfter} → ${strokesAfter2} | ${toast11}`)
await cdp.shot('09-scribble')

// 12. undo/redo buttons
await clickText(cdp, 'Undo')
await sleep(700)
const undone = (await currentPage(cdp)).strokes
check('undo button restores scribbled strokes', undone > strokesAfter2, `${strokesAfter2} → ${undone}`)
await clickText(cdp, 'Redo')
await sleep(700)
const redone = (await currentPage(cdp)).strokes
check('redo button re-applies', redone === strokesAfter2, `${undone} → ${redone}`)

// 13. PNG export (downloads are captured by CDP)
await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT }).catch(() => {})
await clickText(cdp, 'Export')

// 14. console errors
await sleep(500)
check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))

console.log('\nsummary:', results.filter((r) => r.ok).length + '/' + results.length, 'passed')
console.log('screenshots →', OUT)
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every((r) => r.ok) ? 0 : 1)
