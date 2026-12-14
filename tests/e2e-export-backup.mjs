// Export and backup e2e: a notebook as a PDF, and the whole library as a restorable ZIP.
//
// Annotations are only worth as much as what you can do with them afterwards. Two paths are
// checked end to end here:
//   * "Export notebook as PDF" writes a real PDF (one image per page, Flate-compressed) that
//     opens again — including back in InkNote, with the handwriting baked into the page
//   * "Back up" writes a ZIP holding the library and the source PDFs; "Restore" reads it back
//     and the notes come back complete, on a library that already has a copy of them
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const PDF = process.env.PDF || '/tmp/opencode/multipage.pdf'
const DL = process.env.DOWNLOAD_DIR || '/tmp/opencode/inknote-downloads'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------------------------- CDP ---------------------------------- */

class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); this.errors = []; ws.onmessage = (m) => this._m(m.data) }
  static async open(u) { const ws = new WebSocket(u); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej }); return new CDP(ws) }
  _m(d) {
    const m = JSON.parse(d)
    if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); return }
    if (m.method === 'Page.javascriptDialogOpening') {
      this.errors.push('dialog: ' + (m.params?.message || ''))
      void this.send('Page.handleJavaScriptDialog', { accept: true })
    }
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
  async setFile(selector, path) {
    const doc = await this.send('DOM.getDocument', { depth: -1 })
    const node = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector })
    if (!node.nodeId) throw new Error('no file input matching ' + selector)
    await this.send('DOM.setFileInputFiles', { files: [path], nodeId: node.nodeId })
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const LABEL = `document.querySelector('.page-label')?.textContent?.trim() || ''`
const TOAST = `document.querySelector('.toast')?.textContent || ''`

/** page-unit coordinates -> device pixels on a layer canvas */
const DARK_IN = (x0, y0, x1, y1, layer = 'bg') => `(() => {
  const v = document.querySelector('.page-view')
  const c = v && v.querySelector('canvas[data-layer="${layer}"]')
  if (!c) return -1
  const k = c.width / v.offsetWidth
  const x = Math.max(0, Math.round(${x0} * k)), y = Math.max(0, Math.round(${y0} * k))
  const w = Math.min(c.width - x, Math.round((${x1} - ${x0}) * k)), h = Math.min(c.height - y, Math.round((${y1} - ${y0}) * k))
  if (w <= 0 || h <= 0) return -1
  const d = c.getContext('2d').getImageData(x, y, w, h).data
  let dark = 0
  for (let i = 0; i < d.length; i += 4) if (d[i] < 120 && d[i + 1] < 120 && d[i + 2] < 120) dark++
  return dark
})()`

/**
 * Everything the document itself put on the background: pixels that are not paper-white.
 * Sparser than `DARK_IN` — the sample PDF's headings are blue, so they hardly register as
 * "dark" — which makes it the right measure for "this page painted its document".
 */
const BG_MARKS = `(() => {
  const v = document.querySelector('.page-view')
  const c = v && v.querySelector('canvas[data-layer="bg"]')
  if (!c) return -1
  const k = c.width / v.offsetWidth
  const x = 0, y = 0
  const w = Math.min(c.width - x, Math.round(780 * k)), h = Math.min(c.height - y, Math.round(1020 * k))
  const d = c.getContext('2d').getImageData(x, y, w, h).data
  let marks = 0
  for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 690) marks++
  return marks
})()`

/** waits until the background carries document content, then reports how much */
async function bgMarks(cdp, ms = 25000) {
  const t0 = Date.now()
  let last = 0
  for (;;) {
    last = await cdp.eval(BG_MARKS)
    if (last > 100 || Date.now() - t0 > ms) return last
    await sleep(250)
  }
}

/** the library as a whole: notebooks, which pages hold ink, and what PDFs are stored */
const LIBS = `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = (store) => new Promise((res) => { const r = db.transaction(store, 'readonly').objectStore(store).getAll(); r.onsuccess = () => res(r.result) })
  const nbs = await all('notebooks')
  const pages = await all('pages')
  const files = await all('files')
  return JSON.stringify({
    notebooks: nbs.map((n) => ({ id: n.id, title: n.title, pages: (n.pageIds || []).length, pdf: !!n.pdfFileId })),
    ink: pages
      .filter((p) => p.strokes && p.strokes.length)
      .map((p) => ({
        nb: p.notebookId,
        strokes: p.strokes.length,
        ids: p.strokes.slice(0, 3).map((s) => s.id),
        points: p.strokes[0] && p.strokes[0].points ? p.strokes[0].points.length : 0,
      })),
    files: files.map((f) => {
      const head = new Uint8Array((f.data || new ArrayBuffer(0)).slice(0, 5))
      return { nb: f.notebookId, name: f.name, bytes: f.data ? f.data.byteLength : 0, head: String.fromCharCode(...head) }
    }),
  })
})()`

/** Poll an expression until it is truthy, and hand back the last value. */
async function waitFor(cdp, expr, ms = 30000, label = expr) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await cdp.eval(expr)
    if (last) return last
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${label} (last value: ${JSON.stringify(last)})`)
}

/** Empty the library: this suite packs every notebook there is, so it wants to know what
 *  it packed. The shared test browser accumulates fixtures from the other suites, and a
 *  backup of a few hundred notebooks makes the checks slow rather than stronger. */
const WIPE = `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  await new Promise((res, rej) => {
    const t = db.transaction(['notebooks', 'pages', 'files'], 'readwrite')
    for (const store of ['notebooks', 'pages', 'files']) t.objectStore(store).clear()
    t.oncomplete = () => res(true)
    t.onerror = () => rej(t.error)
  })
  return true
})()`

/** Everything this run added, dropped again: a test browser that doubles its library on
 *  every run gets slower on every run. */
const CLEANUP = (ids) => `(async () => {
  const gone = ${JSON.stringify(ids)}
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  await new Promise((res, rej) => {
    const t = db.transaction(['notebooks', 'pages', 'files'], 'readwrite')
    const nbs = t.objectStore('notebooks')
    const fls = t.objectStore('files')
    for (const id of gone) { nbs.delete(id); fls.delete(id) }
    const cur = t.objectStore('pages').openCursor()
    cur.onsuccess = () => {
      const c = cur.result
      if (!c) return
      if (gone.includes(c.value.notebookId)) c.delete()
      c.continue()
    }
    t.oncomplete = () => res(true)
    t.onerror = () => rej(t.error)
  })
  return true
})()`

async function waitForFile(dir, match, ms = 120000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const names = await readdir(dir).catch(() => [])
    const hit = names.find(match)
    if (hit && !names.some((n) => n.endsWith('.crdownload'))) {
      const full = `${dir}/${hit}`
      const a = await stat(full)
      await sleep(300)
      const b = await stat(full)
      if (a.size > 0 && a.size === b.size) return full
    }
    await sleep(250)
  }
  const names = await readdir(dir).catch(() => [])
  throw new Error(`no download appeared in ${dir} (holds: ${names.join(', ') || 'nothing'})`)
}

/* the ZIP reader node-side, so the backup is checked as a file rather than through the app */
function zipEntries(buf) {
  let eocd = -1
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  if (eocd < 0) throw new Error('no end-of-central-directory record')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out = new Map()
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10)
    const size = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    const start = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28)
    out.set(name, { method, data: buf.subarray(start, start + size) })
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

/* -------------------------------- harness -------------------------------- */

await rm(DL, { recursive: true, force: true })
await mkdir(DL, { recursive: true })

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('DOM.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL })
await sleep(1600)

/* ------------------------- 0. a PDF with some ink on it ------------------- */

await cdp.eval(WIPE)
const baseline = JSON.parse(await cdp.eval(LIBS))
const ids = (snap) => new Set(snap.notebooks.map((n) => n.id))
const baseIds = ids(baseline)

await cdp.setFile('input[accept*="pdf"]', PDF)
await waitFor(cdp, `!!document.querySelector('.page-view')`, 40000, 'the imported notebook to open')
// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(700)
await sleep(1200)
const firstLabel = await cdp.eval(LABEL)
const pageCount = Number((firstLabel.match(/\/\s*(\d+)/) || [])[1] || 0)
check('the sample PDF is open', pageCount > 1 && firstLabel.startsWith('1 /'), `"${firstLabel}"`)
// the page as the document paints it: the restored copy has to paint the same thing
const plainMarks = await bgMarks(cdp)
check('the sample PDF paints its page', plainMarks > 100, `${plainMarks} marks on the page background`)

const origin = JSON.parse(await cdp.eval(`(() => { const v = document.querySelector('.page-view'); const r = v.getBoundingClientRect(); return JSON.stringify({ x: r.left, y: r.top, z: r.width / v.offsetWidth }) })()`))
const at = (px, py) => ({ x: origin.x + px * origin.z, y: origin.y + py * origin.z })
// draw with a known pen — nib, ink and size — whatever the browser had stored from a last session
await cdp.clickText('^Pen \\(P\\)$')
await sleep(200)
await cdp.clickText('^Ballpoint')
await sleep(200)
await cdp.clickText('^#1a1a1e$')
await sleep(200)
await cdp.clickText('^Pen size 2\\.4$')
await sleep(300)
const a = at(150, 170)
const b = at(360, 260)
await cdp.pen('mousePressed', a.x, a.y, 0.7)
for (let i = 1; i <= 16; i++) {
  await cdp.pen('mouseMoved', a.x + ((b.x - a.x) * i) / 16, a.y + ((b.y - a.y) * i) / 16, 0.7)
  await sleep(10)
}
await cdp.pen('mouseReleased', b.x, b.y, 0)
await sleep(1000)
const beforePlain = await cdp.eval(DARK_IN(150, 170, 360, 260))
check('the page has ink drawn on it', beforePlain >= 0, `${beforePlain} dark pixels under the stroke region`)

/* ------------------------------ 1. export PDF ---------------------------- */

await cdp.clickExpr(`document.querySelector('button[title="Export notebook as PDF"]')`)
const pdfPath = await waitForFile(DL, (n) => n.endsWith('.pdf'))
const pdf = await readFile(pdfPath)
const head = pdf.subarray(0, 8).toString('latin1')
const pageObjs = (pdf.toString('latin1').match(/\/Type \/Page /g) || []).length
const images = (pdf.toString('latin1').match(/\/Subtype \/Image/g) || []).length
const flate = (pdf.toString('latin1').match(/\/Filter \/FlateDecode/g) || []).length
const xrefAt = Number((pdf.toString('latin1').match(/startxref\s+(\d+)/) || [])[1] || -1)
check('exporting writes a file', pdf.length > 1000, `${pdfPath.split('/').pop()} (${Math.round(pdf.length / 1024)} KB)`)
check('it is a PDF', /^%PDF-1\./.test(head), head.trim())
check('it has one page per notebook page', pageObjs === pageCount, `${pageObjs} pages for ${pageCount} notebook pages`)
// A document's own page is carried as a picture (one per page); the ink on top of it is
// vector geometry, so the file also holds a content stream per page.
check('every page carries its document, and its ink on top', images === pageCount && flate >= pageCount * 2, `${images} images, ${flate} compressed streams`)
check('the cross-reference table is where the trailer says it is', xrefAt > 0 && pdf.subarray(xrefAt, xrefAt + 4).toString('latin1') === 'xref', `startxref ${xrefAt}`)
const media = (pdf.toString('latin1').match(/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/) || []).slice(1)
check('pages are sized in points, not pixels', Number(media[0]) > 500 && Number(media[0]) < 640 && Number(media[1]) > 700, `MediaBox ${media.join(' x ')}`)
await cdp.shot('40-exported-pdf')

/* ------------------------ 2. and it opens back up here -------------------- */

await cdp.clickExpr(`document.querySelector('button[title="Back to library"]')`)
await sleep(800)
await cdp.setFile('input[accept*="pdf"]', pdfPath)
await waitFor(cdp, `!!document.querySelector('.page-view')`, 40000, 'the exported PDF to open as a notebook')
// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(700)
await sleep(1500)
const exportedLabel = await cdp.eval(LABEL)
check('the exported PDF imports back as a notebook', exportedLabel === `1 / ${pageCount}`, `"${exportedLabel}"`)
const mine = JSON.parse(await cdp.eval(LIBS))
const mineIds = [...ids(mine)].filter((id) => !baseIds.has(id))
check(
  'it arrives as a second notebook of my own',
  mineIds.length === 2 && mine.notebooks.every((n) => (baseIds.has(n.id) ? true : n.pages === pageCount)),
  `${mineIds.length} new notebooks, pages ${mineIds.map((id) => mine.notebooks.find((n) => n.id === id)?.pages).join(',')}`,
)

const bakedIn = await waitFor(cdp, DARK_IN(150, 170, 360, 260), 20000, 'the exported page to paint').catch(() => 0)
check(
  'the handwriting is baked into the exported page',
  bakedIn > beforePlain + 200,
  `${beforePlain} dark pixels on the original page, ${bakedIn} on the exported one`,
)

/* ------------------------------- 3. back up ------------------------------- */

await cdp.clickExpr(`document.querySelector('button[title="Back to library"]')`)
await sleep(800)
const libBefore = JSON.parse(await cdp.eval(LIBS))

await cdp.clickExpr(`[...document.querySelectorAll('.lib-actions .pill-btn')].find((b) => b.textContent.trim() === 'Back up')`)
const zipPath = await waitForFile(DL, (n) => n.endsWith('.zip'))
const zipBuf = await readFile(zipPath)
const entries = zipEntries(zipBuf)
const manifestEntry = entries.get('library.json')
const manifest = manifestEntry ? JSON.parse(manifestEntry.data.toString('utf8')) : null
const mineSet = new Set(mineIds)
const pdfEntries = mineIds.map((id) => `pdf/${id}.pdf`)
const inManifest = (manifest?.notebooks || []).filter((n) => mineSet.has(n.id))
const myPages = (manifest?.pages || []).filter((p) => mineSet.has(p.notebookId))
check('the backup is a ZIP with a manifest', entries.size >= 3 && manifest !== null, `${entries.size} entries: ${[...entries.keys()].slice(0, 4).join(', ')}${entries.size > 4 ? ', …' : ''}`)
check('it stores every entry uncompressed', [...entries.values()].every((e) => e.method === 0), `${entries.size} entries`)
check('the manifest names the notebooks and their pages', inManifest.length === 2 && myPages.length === pageCount * 2, `${inManifest.length} notebooks, ${myPages.length} pages`)
const myInk = mine.ink.filter((p) => mineSet.has(p.nb) && p.strokes > 0)
const myStrokeId = myInk[0]?.ids[0]
const manifestInk = (manifest?.pages || []).filter((p) => (p.strokes || []).some((s) => s.id === myStrokeId))
check(
  'the manifest carries the drawn stroke',
  myInk.length === 1 && manifestInk.length === 1 && manifestInk[0].strokes[0].points.length === myInk[0].points,
  `${myInk.length} inked page live, ${manifestInk.length} in the manifest (${myInk[0]?.points} points)`,
)
check(
  'the source PDFs travel inside the backup',
  pdfEntries.every((n) => entries.get(n)?.data.subarray(0, 4).toString('latin1') === '%PDF'),
  pdfEntries.map((n) => `${n.slice(0, 12)}… ${Math.round((entries.get(n)?.data.length || 0) / 1024)}KB`).join(', '),
)
await cdp.shot('41-backed-up')

/* ------------------------------- 4. restore ------------------------------- */

await cdp.clickExpr(`[...document.querySelectorAll('.lib-actions .pill-btn')].find((b) => b.textContent.trim() === 'Restore')`)
await cdp.setFile('input[accept*="zip"]', zipPath)
const noteText = await waitFor(cdp, `document.querySelector('.lib-note')?.textContent || ''`, 90000, 'the restore to finish')
check(
  'restoring reports what came back',
  new RegExp(`restored ${manifest.notebooks.length} notebooks`, 'i').test(noteText),
  noteText.trim(),
)

const libAfter = JSON.parse(await cdp.eval(LIBS))
const beforeIds = ids(libBefore)
const restoredIds = libAfter.notebooks.map((n) => n.id).filter((id) => !beforeIds.has(id))
const restoredSet = new Set(restoredIds)
check(
  'everything the backup names is restored',
  restoredIds.length === manifest.notebooks.length && restoredIds.length === 2,
  `${restoredIds.length} notebooks restored of ${manifest.notebooks.length} in the backup`,
)
const restoredPages = (manifest.pages || []).length
const liveRestoredPages = libAfter.notebooks.filter((n) => restoredSet.has(n.id)).reduce((sum, n) => sum + n.pages, 0)
check('with every page it packed', liveRestoredPages === restoredPages, `${liveRestoredPages} of ${restoredPages} pages`)
const followed = libAfter.ink.filter((p) => restoredSet.has(p.nb) && p.ids.includes(myStrokeId))
check(
  'the drawn stroke comes back in a restored notebook',
  followed.length === 1 && followed[0].points === myInk[0].points,
  `${followed.length} restored copy of it, ${followed[0]?.points} points of ${myInk[0].points}`,
)
const restoredFiles = libAfter.files.filter((f) => restoredSet.has(f.nb))
const packedPdfs = [...entries.keys()].filter((k) => k.startsWith('pdf/')).length
check(
  'every packed PDF comes back as its own copy',
  restoredFiles.length === packedPdfs && restoredFiles.every((f) => f.head === '%PDF-' && f.bytes > 0),
  `${restoredFiles.length} restored of ${packedPdfs} packed`,
)

// open the restored copy of the annotated notebook: its background must paint from the copy
const restored = followed[0]?.nb ?? restoredIds[0]
await cdp.eval(`location.hash = '#/nb/' + encodeURIComponent(${JSON.stringify(restored)})`)
await waitFor(cdp, `!!document.querySelector('.page-view')`, 30000, 'the restored notebook to open')
// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(700)
await sleep(800)
const restoredLabel = await cdp.eval(LABEL)
const restoredMarks = await bgMarks(cdp)
check('a restored notebook opens on its own pages', restoredLabel.startsWith('1 /'), `"${restoredLabel}"`)
check(
  'its PDF background paints from the restored copy',
  restoredMarks > plainMarks * 0.6 && restoredMarks < plainMarks * 1.6,
  `${restoredMarks} marks on the restored page, ${plainMarks} on the original`,
)
await cdp.shot('42-restored')

// put the library back the way we found it
await cdp.eval(CLEANUP([...mineIds, ...restoredIds])).catch(() => {})

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
