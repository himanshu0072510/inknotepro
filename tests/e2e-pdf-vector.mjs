// The PDF export as vectors e2e.
//
// The export is a *drawing*, not a photograph of a drawing: the ink is written out as vector
// paths, the typed words as real text a reader can select, and the paper as rules and fills.
// This suite checks that in the file itself — in the content stream a page carries — and then
// that the file still opens as a notebook with everything on it.
//
// What cannot be drawn is carried as an image: a document's own page, a photograph. A blank
// sheet has neither, so a notebook of one's own exports with no image in it at all.
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { deflateSync, inflateSync } from 'node:zlib'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const DL = process.env.DOWNLOAD_DIR || '/tmp/opencode/inknote-downloads'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------------------------- CDP ---------------------------------- */

class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); this.errors = []; ws.onmessage = (m) => this._m(m.data) }
  static async open(u) { const ws = new WebSocket(u); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej }); return new CDP(ws) }
  _m(d) {
    const m = JSON.parse(d)
    if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); return }
    if (m.method === 'Page.javascriptDialogOpening') { this.errors.push('dialog: ' + (m.params?.message || '')); void this.send('Page.handleJavaScriptDialog', { accept: true }) }
    if (m.method === 'Runtime.exceptionThrown') this.errors.push('exception: ' + (m.exceptionDetails?.exception?.description || m.exceptionDetails?.text))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async mouse(type, x, y, extra = {}) { await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra }) }
  async click(x, y) { await this.mouse('mousePressed', x, y); await this.mouse('mouseReleased', x, y); await sleep(250) }
  async drag(x0, y0, x1, y1, steps = 10) {
    await this.mouse('mousePressed', x0, y0)
    for (let i = 1; i <= steps; i++) { await this.mouse('mouseMoved', x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps); await sleep(8) }
    await this.mouse('mouseReleased', x1, y1)
    await sleep(300)
  }
  async pen(type, x, y, force = 0.6) { await this.mouse(type, x, y, { pointerType: 'pen', force }) }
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
  async setFile(selector, path) {
    const doc = await this.send('DOM.getDocument', { depth: -1 })
    const node = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector })
    if (!node.nodeId) throw new Error('no file input matching ' + selector)
    await this.send('DOM.setFileInputFiles', { files: [path], nodeId: node.nodeId })
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

async function waitFor(cdp, expr, ms = 30000, label = expr) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await cdp.eval(expr)
    if (last) return last
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`)
}

/* ------------------------------ the PDF file ------------------------------ */

/** Every object in a PDF, with the bytes it starts at. */
function pdfObjects(buf) {
  const s = buf.toString('latin1')
  const out = []
  const re = /(\d+) 0 obj\n/g
  let m
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length
    const end = s.indexOf('\nendobj\n', start)
    if (end < 0) continue
    out.push({ num: Number(m[1]), body: s.slice(start, end), start })
  }
  return out
}

/** The bytes of an object's stream, read to its own length. */
function streamBytes(buf, obj) {
  const at = obj.body.indexOf('stream\n')
  if (at < 0) return null
  const len = Number(/\/Length (\d+)/.exec(obj.body.slice(0, at))?.[1] ?? 0)
  const from = obj.start + at + 7
  return buf.subarray(from, from + len)
}

/** The content stream of every page, unpacked. */
function pageStreams(buf) {
  const objs = pdfObjects(buf)
  const out = []
  for (const o of objs) {
    if (!/\/Type \/Page[^s]/.test(o.body)) continue
    const ref = Number(/\/Contents (\d+) 0 R/.exec(o.body)?.[1] ?? 0)
    const content = objs.find((x) => x.num === ref)
    if (!content) continue
    const raw = streamBytes(buf, content)
    if (!raw) continue
    const text = raw.length && content.body.includes('/FlateDecode') ? inflateSync(raw).toString('latin1') : raw.toString('latin1')
    out.push({ page: o, ops: text, resources: o.body })
  }
  return out
}

const LABEL = `document.querySelector('.page-label')?.textContent?.trim() || ''`

/** page-unit coordinates -> device pixels on a layer canvas */
const DARK_IN = (x0, y0, x1, y1, layer = 'ink') => `(() => {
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

const CLEANUP = (ids) => `(async () => {
  const gone = ${JSON.stringify(ids)}
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  await new Promise((res, rej) => {
    const t = db.transaction(['notebooks', 'pages', 'files', 'images'], 'readwrite')
    const nbs = t.objectStore('notebooks')
    const fls = t.objectStore('files')
    for (const id of gone) { nbs.delete(id); fls.delete(id) }
    const cur = t.objectStore('pages').openCursor()
    cur.onsuccess = () => { const c = cur.result; if (!c) return; if (gone.includes(c.value.notebookId)) c.delete(); c.continue() }
    // the pictures this notebook used go with it: an orphaned bitmap is storage nobody
    // asked for, and it would travel inside the next backup
    const pics = t.objectStore('images').openCursor()
    pics.onsuccess = () => { const c = pics.result; if (!c) return; if (gone.includes(c.value.notebookId)) c.delete(); c.continue() }
    t.oncomplete = () => res(true)
    t.onerror = () => rej(t.error)
  })
  return true
})()`

/** the notebook's id, read out of the library */
const NOTEBOOK_ID = (title) => `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = (store) => new Promise((res) => { const r = db.transaction(store, 'readonly').objectStore(store).getAll(); r.onsuccess = () => res(r.result) })
  const nb = (await all('notebooks')).find((n) => n.title === ${JSON.stringify(title)})
  return nb ? nb.id : ''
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
  throw new Error(`no download appeared in ${dir}`)
}

/** The same file, written again: a second export of the same notebook replaces the first. */
async function waitForRewrittenFile(dir, match, since, ms = 120000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const names = await readdir(dir).catch(() => [])
    const hit = names.find(match)
    if (hit && !names.some((n) => n.endsWith('.crdownload'))) {
      const full = `${dir}/${hit}`
      const a = await stat(full)
      if (a.mtimeMs > since) {
        await sleep(300)
        const b = await stat(full)
        if (a.size > 0 && a.size === b.size) return full
      }
    }
    await sleep(250)
  }
  throw new Error(`no new download appeared in ${dir}`)
}

/* -------------------------------- a picture -------------------------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** A small PNG of flat colour: a picture to put on the page. */
function makePng(w, h, pixel) {
  const stride = w * 4 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixel(x, y)
      const o = y * stride + 1 + x * 4
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = b
      raw[o + 3] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/* -------------------------------- harness -------------------------------- */

await mkdir(OUT, { recursive: true })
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

const TITLE = 'Vector export suite'
let nbId = ''

try {
  /* ------------------------ 0. a notebook of one's own -------------------- */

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
  await cdp.clickText('Fit to screen')
  await sleep(700)
  nbId = await cdp.eval(NOTEBOOK_ID(TITLE))
  check('a notebook of my own opens', !!nbId, nbId)

  const pageBox = await cdp.box(`document.querySelector('.page-view')`)
  const pageScale = await cdp.eval(`(() => { const v = document.querySelector('.page-view'); return v.getBoundingClientRect().width / v.offsetWidth })()`)
  const at = (x, y) => [pageBox.left + x * pageScale, pageBox.top + y * pageScale]

  /* --------------------------- 1. ink on the page ------------------------- */

  // a pen stroke
  await cdp.clickText('^Pen \\(P\\)$')
  await sleep(250)
  await cdp.clickText('^Ballpoint')
  await sleep(200)
  const a = at(120, 160)
  const b = at(420, 300)
  await cdp.pen('mousePressed', a[0], a[1], 0.7)
  for (let i = 1; i <= 14; i++) {
    await cdp.pen('mouseMoved', a[0] + ((b[0] - a[0]) * i) / 14, a[1] + ((b[1] - a[1]) * i) / 14, 0.7)
    await sleep(10)
  }
  await cdp.pen('mouseReleased', b[0], b[1], 0)
  await sleep(800)

  // a highlighter stroke over it
  await cdp.clickText('^Highlighter \\(H\\)$')
  await sleep(250)
  const c = at(120, 340)
  const d = at(430, 380)
  await cdp.pen('mousePressed', c[0], c[1], 0.5)
  for (let i = 1; i <= 10; i++) {
    await cdp.pen('mouseMoved', c[0] + ((d[0] - c[0]) * i) / 10, c[1] + ((d[1] - c[1]) * i) / 10, 0.5)
    await sleep(10)
  }
  await cdp.pen('mouseReleased', d[0], d[1], 0)
  await sleep(800)

  // a typed box
  await cdp.clickText('^Text \\(T\\)')
  await sleep(300)
  await cdp.click(...at(90, 460))
  await sleep(400)
  await cdp.typeText('Vector words')
  await cdp.key('Enter', 'Enter', 13, 2) // Ctrl+Enter commits
  await sleep(800)

  // a picture, dropped on the page: a PNG with transparency, and a JPEG
  const picBytes = makePng(120, 80, (x, y) =>
    x < 4 || y < 4 ? [0, 0, 0, 255] : y < 40 ? [220, 60, 40, 255] : [220, 60, 40, 90],
  )
  const picB64 = picBytes.toString('base64')
  const dropped = await cdp.eval(`(async () => {
    const bytes = Uint8Array.from(atob('${picB64}'), (c) => c.charCodeAt(0))
    const file = new File([bytes], 'dropped.png', { type: 'image/png' })
    const d = new DataTransfer()
    d.items.add(file)
    const stage = document.querySelector('.stage')
    stage.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: d }))
    await new Promise((r) => setTimeout(r, 600))

    // the same picture as a JPEG: a photograph arrives that way
    const canvas = document.createElement('canvas')
    canvas.width = 100
    canvas.height = 60
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#2f6fd0'
    ctx.fillRect(0, 0, 100, 60)
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9))
    const jpg = new File([blob], 'photo.jpg', { type: 'image/jpeg' })
    const dj = new DataTransfer()
    dj.items.add(jpg)
    stage.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dj }))
    return true
  })()`)
  await sleep(1800)
  check('pictures land on the page', dropped === true, 'dropped')

  const inkBefore = await cdp.eval(DARK_IN(120, 160, 420, 300))
  check('the page carries ink, highlighter and a typed box', inkBefore > 100, `${inkBefore} dark pixels`)

  /* --------------------------- 2. the export ----------------------------- */

  await cdp.clickExpr(`document.querySelector('button[title="Export notebook as PDF"]')`)
  const pdfPath = await waitForFile(DL, (n) => n.endsWith('.pdf'))
  const buf = await readFile(pdfPath)
  const text = buf.toString('latin1')
  const pages = pageStreams(buf)
  check('the export writes a PDF', /^%PDF-1\./.test(text.slice(0, 8)) && pages.length === 1, `${pages.length} page(s), ${Math.round(buf.length / 1024)} KB`)

  const ops = pages[0]?.ops ?? ''

  /* ------------------------- 3. what the file holds ---------------------- */

  // the ink is geometry, not pixels
  const pathOps = (ops.match(/^[\d.-]+ [\d.-]+ (m|l|c)$/gm) || []).length
  check('the ink is written out as vector paths', pathOps > 20, `${pathOps} path operators`)
  check('and the paths are filled, not merely stroked', /\bf\b/.test(ops) && /\bS\b/.test(ops), 'a fill and a stroke')

  // the words are real text
  check('the typed words are real text in the file', /\bBT\b/.test(ops) && /\bTj\b/.test(ops) && ops.includes('Vector words'), ops.includes('Vector words') ? 'the words are in the stream' : 'no words found')
  check('the text is set in one of the standard faces', /\/F[123] [\d.]+ Tf/.test(ops) && /\/BaseFont \/(Helvetica|Times-Roman|Courier)/.test(text), 'a standard face')

  // a blank sheet is drawn, not photographed — but a picture on it cannot be drawn
  const images = (text.match(/\/Subtype \/Image/g) || []).length
  check('a blank page carries only its pictures, no page-sized picture', images === 3, `${images} images (two pictures and the mask of one)`)
  const pictureDims = [...text.matchAll(/\/Subtype \/Image[\s\S]{0,120}?\/Width (\d+)[\s\S]{0,120}?\/Height (\d+)/g)].flatMap((m) => [m[1], m[2]])
  check('and the pictures are carried at their own size', pictureDims.includes('120') && pictureDims.includes('80') && pictureDims.includes('100'), `sizes ${pictureDims.join(', ')}`)
  check('a picture with transparency brings a mask with it', /\/SMask \d+ 0 R/.test(text), 'an SMask')
  check('a JPEG travels as it is, not re-encoded', /\/Filter \/DCTDecode/.test(text), 'a DCTDecode stream')

  // the highlighter multiplies into the paper
  const multiply = /\/Type \/ExtGState[^>]*\/BM \/Multiply/.test(text)
  check('the highlighter multiplies into the page', multiply, multiply ? 'a Multiply blend state' : 'no blend state found')

  // the file is small: a page of ink is a few kilobytes, not a picture of a page
  check('and the file is a fraction of a picture of the page', buf.length < 60 * 1024, `${Math.round(buf.length / 1024)} KB`)

  // the page is sized in points
  const media = (text.match(/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/) || []).slice(1)
  check('the page is sized in points', Number(media[0]) > 500 && Number(media[0]) < 640, `MediaBox ${media.join(' x ')}`)

  await cdp.shot('50-vector-export')

  /* ---------------- 3b. the paper, drawn rather than pictured -------------- */

  // the isometric grid is clipped to the margin: the clip has to travel with it
  await cdp.clickText('Page setup')
  await sleep(500)
  await cdp.clickText('Isometric paper')
  await sleep(600)
  await cdp.clickExpr(`document.querySelector('.page-view')`)
  await sleep(300)
  const isoAt = Date.now()
  await cdp.clickExpr(`document.querySelector('button[title="Export notebook as PDF"]')`)
  const isoPath = await waitForRewrittenFile(DL, (n) => n.endsWith('.pdf'), isoAt)
  const isoOps = pageStreams(await readFile(isoPath))[0]?.ops ?? ''
  check('the isometric grid is drawn, and clipped to the margin', /\bW n\b/.test(isoOps) && (isoOps.match(/^[\d.-]+ [\d.-]+ l$/gm) || []).length > 20, `${(isoOps.match(/^[\d.-]+ [\d.-]+ l$/gm) || []).length} lines, ${/\bW n\b/.test(isoOps) ? 'clipped' : 'not clipped'}`)
  const isoText = (await readFile(isoPath)).toString('latin1')
  const pageSized = [...isoText.matchAll(/\/Subtype \/Image[\s\S]{0,120}?\/Width (\d+)/g)].filter((m) => Number(m[1]) > 400)
  check('and the paper itself is a filled shape, not a picture', /\bre\b/.test(isoOps) && pageSized.length === 0, `the sheet is a fill, ${pageSized.length} page-sized pictures`)

  // the weekly planner's day names are centred text on the sheet
  await cdp.clickText('Page setup')
  await sleep(500)
  await cdp.clickText('Weekly paper')
  await sleep(600)
  const weekAt = Date.now()
  await cdp.clickExpr(`document.querySelector('button[title="Export notebook as PDF"]')`)
  const weekPath = await waitForRewrittenFile(DL, (n) => n.endsWith('.pdf'), weekAt)
  const weekOps = pageStreams(await readFile(weekPath))[0]?.ops ?? ''
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].filter((d) => weekOps.includes(`(${d})`))
  check('the week planner writes its day names as text', days.length === 7, `${days.length} of seven day names in the file`)

  /* --------------------- 4. and it opens back up here -------------------- */

  await cdp.clickExpr(`document.querySelector('button[title="Back to library"]')`)
  await sleep(800)
  await cdp.setFile('input[accept*="pdf"]', pdfPath)
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 40000, 'the exported PDF to open as a notebook')
  await cdp.clickText('Fit to screen')
  await sleep(900)
  const label = await cdp.eval(LABEL)
  check('the exported PDF opens as a notebook', label.startsWith('1 /'), `"${label}"`)

  const inkAfter = await waitFor(cdp, DARK_IN(120, 160, 420, 300), 20000, 'the exported page to paint').catch(() => 0)
  check('the handwriting comes back on the page', inkAfter > 100, `${inkAfter} dark pixels on the exported page`)

  await cdp.shot('51-vector-reimported')
} finally {
  await cdp.eval(CLEANUP([nbId])).catch(() => {})
}

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
