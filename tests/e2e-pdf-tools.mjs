// PDF tools e2e: the document's own bookmarks, jumping, page reordering, warmed page turns.
//
// A study PDF is a book: it has chapters, it is long, and it is annotated out of order.
// The app should use the book's own structure and keep the reader's pages warm:
//   * the Contents popover lists the PDF's bookmark tree (indented) and jumps to the page
//     each bookmark points at; it is only offered when the document actually has one
//   * the page rail takes a page number to jump to, and a page can be moved up/down or
//     duplicated (with its ink) - undoably
//   * the pages either side of the reader are rasterised ahead of time, so turning the page
//     blits a finished raster instead of waiting for pdf.js
//
// The PDF is generated here (4 pages, a nested outline) so the checks do not depend on a
// file from the user's disk.
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const PDF = process.env.OUTLINE_PDF || '/tmp/opencode/outline.pdf'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ------------------------------ the test PDF ------------------------------ */

/** A 4-page PDF with a nested outline, assembled by hand (offsets and xref included). */
function buildOutlinePdf() {
  const objs = new Map()
  objs.set(1, '<< /Type /Catalog /Pages 2 0 R /Outlines 20 0 R >>')
  objs.set(2, '<< /Type /Pages /Kids [5 0 R 6 0 R 7 0 R 8 0 R] /Count 4 >>')
  for (let i = 0; i < 4; i++) {
    objs.set(5 + i, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> >> /Contents ${11 + i} 0 R >>`)
  }
  for (let i = 0; i < 4; i++) {
    const text = `BT /F1 240 Tf 170 300 Td (${i + 1}) Tj ET`
    objs.set(11 + i, `<< /Length ${text.length} >>\nstream\n${text}\nendstream`)
  }
  objs.set(10, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  // bookmarks: page refs 5/6/8 are PDF pages 1/2/4
  objs.set(20, '<< /Type /Outlines /First 21 0 R /Last 23 0 R /Count 3 >>')
  objs.set(21, '<< /Title (Chapter One) /Parent 20 0 R /Dest [5 0 R /Fit] /Next 23 0 R /First 22 0 R /Last 22 0 R /Count 1 >>')
  objs.set(22, '<< /Title (Section One) /Parent 21 0 R /Dest [6 0 R /Fit] >>')
  objs.set(23, '<< /Title (Chapter Two) /Parent 20 0 R /Dest [8 0 R /Fit] /Prev 21 0 R >>')

  const nums = [...objs.keys()].sort((a, b) => a - b)
  const size = nums[nums.length - 1] + 1
  let out = '%PDF-1.7\n'
  const offsets = new Map()
  for (const num of nums) {
    offsets.set(num, out.length)
    out += `${num} 0 obj\n${objs.get(num)}\nendobj\n`
  }
  const xref = out.length
  out += `xref\n0 ${size}\n0000000000 65535 f \n`
  for (let i = 1; i < size; i++) {
    const off = offsets.get(i)
    out += off === undefined ? '0000000000 65535 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return out
}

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
  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`)) }
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('control not found: ' + expr)
    await this.click(b.x, b.y)
    await sleep(250)
  }
  async clickText(re) {
    await this.clickExpr(`[...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const LABEL = `document.querySelector('.page-label')?.textContent?.trim() || ''`
const TOAST = `document.querySelector('.toast')?.textContent || ''`
/** Put a page number in the jump box the way React's onChange sees it, then press Enter. */
async function typePage(cdp, expr, text) {
  await cdp.eval(`(() => {
    const el = ${expr}
    el.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    if (setter) setter.call(el, ${JSON.stringify(text)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(150)
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await sleep(800)
}

/** the notebook's pages, in rail order, with their ink and their PDF page */
const MODEL = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const pages = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const nb = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').get(nbId); r.onsuccess = () => res(r.result) })
  const mine = pages.filter((p) => p.notebookId === nbId)
  const byId = new Map(mine.map((p) => [p.id, p]))
  return JSON.stringify({
    order: (nb?.pageIds || []).map((id) => mine.find((p) => p.id === id)?.pdfPageIndex ?? null),
    counts: (nb?.pageIds || []).map((id) => byId.get(id)?.strokes.length ?? -1),
    total: mine.length,
  })
})()`
/** is a rasterised PDF page sitting in the app's warm cache? (proves the prefetch ran)
    The key leads with the document's fingerprint, so match the page@size tail. */
const CACHED = (pdfPageIndex) => `(() => {
  const c = document.querySelector('.page-view canvas[data-layer="bg"]')
  if (!c) return false
  const want = ${pdfPageIndex} + '@' + c.width + 'x' + c.height
  return !!window.__inknoteRasters && [...window.__inknoteRasters.keys()].some((k) => k.endsWith(want))
})()`

/* -------------------------------- harness -------------------------------- */

await writeFile(PDF, buildOutlinePdf(), 'utf8')

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
// a fresh tab is not always the focused one in a long-lived browser: without this the
// page produces no frames, so requestAnimationFrame-driven paths and screenshots stall
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('DOM.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1600)

const doc = await cdp.send('DOM.getDocument', { depth: -1 })
const input = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' })
check('file input present', input.nodeId > 0)
await cdp.send('DOM.setFileInputFiles', { files: [PDF], nodeId: input.nodeId })
await sleep(4500)
const page0 = await cdp.eval(LABEL)
check('generated PDF imported as four pages', page0 === '1 / 4', `"${page0}"`)
await cdp.shot('80-pdf-imported')

/* --------------------------- 1. the bookmark tree -------------------------- */

const contentsBtn = await cdp.eval(`!!document.querySelector('.icon-btn[title^="Contents"]')`)
check('a PDF with bookmarks offers a contents button', contentsBtn)
await cdp.clickText('Contents \\(PDF bookmarks\\)')
const entries = await cdp.eval(`JSON.stringify([...document.querySelectorAll('.outline-item')].map((e) => ({ title: e.textContent.trim(), indent: parseFloat(getComputedStyle(e).paddingLeft) })))`)
const list = JSON.parse(entries)
check(
  'the contents popover lists the bookmarks',
  list.length === 3 && list[0].title === 'Chapter One' && list[1].title === 'Section One' && list[2].title === 'Chapter Two',
  entries.slice(0, 140),
)
check(
  'nested bookmarks are indented one level',
  list[1] && list[0] && list[1].indent > list[0].indent && list[0].indent === list[2].indent,
  list.map((e) => `${e.title}@${e.indent}`).join(' '),
)
await cdp.shot('81-contents')

await cdp.clickText('Chapter Two')
await sleep(900)
const jumpLabel = await cdp.eval(LABEL)
check('a bookmark jumps to the page it points at', jumpLabel === '4 / 4', `"${jumpLabel}"`)

await cdp.clickText('Contents \\(PDF bookmarks\\)')
await cdp.clickText('Section One')
await sleep(900)
const jumpLabel2 = await cdp.eval(LABEL)
check('a nested bookmark jumps to its own page', jumpLabel2 === '2 / 4', `"${jumpLabel2}"`)

/* ----------------------------- 2. jump to page ---------------------------- */

await cdp.clickText('Page manager')
await sleep(500)
await typePage(cdp, `document.querySelector('.page-jump-input')`, '3')
const jumpLabel3 = await cdp.eval(LABEL)
check('typing a page number jumps to that page', jumpLabel3 === '3 / 4', `"${jumpLabel3}"`)

// an out-of-range number is refused and the box snaps back
await typePage(cdp, `document.querySelector('.page-jump-input')`, '9')
const boxVal = await cdp.eval(`document.querySelector('.page-jump-input')?.value || ''`)
const labelAfterBad = await cdp.eval(LABEL)
check('an out-of-range page number is refused', labelAfterBad === '3 / 4' && boxVal === '3', `"${labelAfterBad}" box="${boxVal}"`)

/* ------------------------- 3. reorder and duplicate ----------------------- */

const before = JSON.parse(await cdp.eval(MODEL))
check('the rail starts in PDF order', before.order.join(',') === '0,1,2,3', before.order.join(','))

// the rail is showing page 3 (from the jump): move that page up one slot
await cdp.clickExpr(`document.querySelector('.thumb.active .thumb-tool[title="Move page up"]')`)

await sleep(900)
const afterMove = JSON.parse(await cdp.eval(MODEL))
check('a page can be moved up the rail', afterMove.order.join(',') === '0,2,1,3', afterMove.order.join(','))
check('the toast says what happened', /moved up/i.test(await cdp.eval(TOAST)), await cdp.eval(TOAST))

await cdp.clickText('Undo \\(Ctrl\\+Z\\)')
await sleep(900)
const afterUndoMove = JSON.parse(await cdp.eval(MODEL))
check('moving a page is undoable', afterUndoMove.order.join(',') === '0,1,2,3', afterUndoMove.order.join(','))

// one stroke on the first page, then duplicate it
await cdp.clickExpr(`document.querySelector('.thumb-btn')`)
await sleep(700)
// The app opens the page filled to the screen; the stroke below is placed in page coordinates,
// so take the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(600)
const view = await cdp.box(`document.querySelector('.page-view')`)
const penPts = []
for (let i = 0; i <= 20; i++) penPts.push({ x: view.x - view.w / 2 + view.w * (0.2 + i * 0.02), y: view.y + i * 3 })
await cdp.pen('mousePressed', penPts[0].x, penPts[0].y)
for (const p of penPts.slice(1)) { await cdp.pen('mouseMoved', p.x, p.y); await sleep(8) }
await cdp.pen('mouseReleased', penPts[penPts.length - 1].x, penPts[penPts.length - 1].y)
await sleep(1000)

await cdp.clickExpr(`document.querySelector('.thumb.active .thumb-tool[title="Duplicate page"]')`)
await sleep(1000)
const afterDup = JSON.parse(await cdp.eval(MODEL))
check(
  'duplicating a page copies it with its ink',
  afterDup.total === 5 && afterDup.counts[0] === 1 && afterDup.counts[1] === 1 && afterDup.order.slice(0, 3).join(',') === '0,0,1',
  `${afterDup.order.join(',')} · ink ${afterDup.counts.join(',')}`,
)
await cdp.clickText('Undo \\(Ctrl\\+Z\\)')
await sleep(900)
const afterDupUndo = JSON.parse(await cdp.eval(MODEL))
check('duplicating is undoable', afterDupUndo.total === 4, `${afterDupUndo.total} pages left`)

/* ------------------------- 3b. turning a PDF page ------------------------- */

/** The page in the viewer: its box on screen, and the first inked page's turn and stroke ends
 *  in page units. The document's own height is the axis a quarter turn maps across. */
const PAGE_STATE = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const pages = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const nb = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').get(nbId); r.onsuccess = () => res(r.result) })
  const mine = pages.filter((p) => p.notebookId === nbId)
  const byId = new Map(mine.map((p) => [p.id, p]))
  const inked = (nb?.pageIds || []).map((id) => byId.get(id)).find((p) => p && p.strokes.length)
  const pv = document.querySelector('.page-view')
  const box = pv ? pv.getBoundingClientRect() : null
  const pts = inked ? inked.strokes[0].points : []
  return JSON.stringify({
    w: box ? Math.round(box.width) : -1,
    h: box ? Math.round(box.height) : -1,
    metaH: nb?.pageH ?? -1,
    turn: inked?.pdfRotate ?? 0,
    a: pts[0] ? { x: pts[0].x, y: pts[0].y } : null,
    b: pts[pts.length - 1] ? { x: pts[pts.length - 1].x, y: pts[pts.length - 1].y } : null,
  })
})()`

await cdp.clickExpr(`document.querySelectorAll('.thumb-btn')[0]`)
await sleep(900)
await cdp.clickText('Fit to screen')
await sleep(500)
const beforeTurn = JSON.parse(await cdp.eval(PAGE_STATE))
check(
  'a PDF page offers a turn in the rail',
  beforeTurn.turn === 0 && beforeTurn.h > beforeTurn.w && !!beforeTurn.a,
  `turn ${beforeTurn.turn}, ${beforeTurn.w}×${beforeTurn.h}px`,
)

await cdp.clickExpr(`document.querySelector('.thumb.active .thumb-tool[title="Rotate page"]')`)
await sleep(1200)
const afterTurn = JSON.parse(await cdp.eval(PAGE_STATE))
check(
  'turning it drops the sheet onto its side',
  afterTurn.turn === 90 && afterTurn.w > afterTurn.h,
  `turn ${afterTurn.turn}, ${afterTurn.w}×${afterTurn.h}px`,
)
check('the toast says what happened', /turned 90/i.test(await cdp.eval(TOAST)), await cdp.eval(TOAST))
const a = beforeTurn.a
const a2 = afterTurn.a
check(
  'the ink turns with the paper',
  !!a && !!a2 && Math.abs(a2.x - (beforeTurn.metaH - a.y)) < 0.5 && Math.abs(a2.y - a.x) < 0.5,
  `(${a?.x.toFixed(1)}, ${a?.y.toFixed(1)}) → (${a2?.x.toFixed(1)}, ${a2?.y.toFixed(1)})`,
)
await cdp.shot('83-turned-page')

await cdp.clickText('Undo \\(Ctrl\\+Z\\)')
await sleep(1100)
const undoneTurn = JSON.parse(await cdp.eval(PAGE_STATE))
check(
  'a turn is undoable',
  undoneTurn.turn === 0 &&
    undoneTurn.h > undoneTurn.w &&
    !!a &&
    !!undoneTurn.a &&
    Math.abs(undoneTurn.a.x - a.x) < 0.5 &&
    Math.abs(undoneTurn.a.y - a.y) < 0.5,
  `turn ${undoneTurn.turn}, ${undoneTurn.w}×${undoneTurn.h}px`,
)

/* --------------------------- 4. warmed page turns -------------------------- */

await cdp.clickExpr(`document.querySelectorAll('.thumb-btn')[0]`)
await sleep(1200)
const nextCached = await cdp.eval(CACHED(1))
check('the next PDF page is rasterised before it is shown', nextCached, 'pdf page 2 in the warm cache')

const currentCached = await cdp.eval(CACHED(0))
check('the page being read is cached as a raster', currentCached, 'pdf page 1 in the warm cache')

// the rail is open, and while it is the rail *is* the page control: the corner nav stands down
// so the two cannot sit on top of each other (its clicks used to land on the rail)
check(
  'the corner nav stands down while the rail is open',
  await cdp.eval(`getComputedStyle(document.querySelector('.page-nav')).display === 'none'`),
)

await cdp.clickExpr(`document.querySelectorAll('.thumb-btn')[1]`)
await sleep(1200)
const beyondCached = await cdp.eval(CACHED(2))
check('turning the page warms the following one', beyondCached, 'pdf page 3 in the warm cache')
await cdp.shot('82-warmed-turn')

// the raster the reader is looking at is the cached one: a turn back is instant
await cdp.clickExpr(`document.querySelectorAll('.thumb-btn')[0]`)
await sleep(700)
const firstCached = await cdp.eval(CACHED(0))
check('the page just left stays warm for a turn back', firstCached, 'pdf page 1 still cached')

// and with the rail closed, the corner nav is back and it turns pages too
await cdp.clickText('Page manager')
await sleep(500)
await cdp.clickText('Next page')
await sleep(900)
const navLabel = await cdp.eval(LABEL)
check('the corner nav turns pages again once the rail is gone', navLabel === '2 / 4', `"${navLabel}"`)
await cdp.clickText('Previous page')
await sleep(600)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
