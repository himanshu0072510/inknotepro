// PDF import + annotation e2e (uses a real PDF from ~/Downloads)
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = 'http://127.0.0.1:5175/'
const PDF = process.env.PDF || '/home/devasthanams/Downloads/exam-report.pdf'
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
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async mouse(type, x, y, extra = {}) { await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra }) }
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
await cdp.send('DOM.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1500)

// import the PDF through the real file input
const doc = await cdp.send('DOM.getDocument', { depth: -1 })
const input = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' })
check('file input present', input.nodeId > 0)
await cdp.send('DOM.setFileInputFiles', { files: [PDF], nodeId: input.nodeId })
await sleep(4000)

const hash = await cdp.eval('location.hash')
check('import opens the notebook', /^#\/nb\//.test(hash), hash)
const pages = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages', 'readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks', 'readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  const nb = nbs.filter((n) => n.pdfName).sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return { pages: all.filter((p) => p.notebookId === nb?.id).map((p) => p.pdfPageIndex), pdfName: nb?.pdfName, pageW: nb?.pageW, pageH: nb?.pageH }
})()`)
check('pdf notebook has pages mapped to pdf pages', pages.pages.length > 0 && pages.pages.every((i) => typeof i === 'number'), `${pages.pages.length} pages · ${pages.pdfName}`)
check('page geometry set from the PDF', pages.pageH > 0 && pages.pageW > 0, `page ${pages.pageW}×${pages.pageH}`)

// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
const fitBtn = JSON.parse(await cdp.eval(`(() => {
  const b = [...document.querySelectorAll('button')].find((e) => /Fit to screen/.test(e.getAttribute('title') || ''))
  if (!b) return 'null'
  const r = b.getBoundingClientRect()
  return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
})()`))
if (fitBtn) {
  await cdp.mouse('mousePressed', fitBtn.x, fitBtn.y)
  await cdp.mouse('mouseReleased', fitBtn.x, fitBtn.y)
}
await sleep(600)

// the background canvas must actually contain PDF pixels (not a blank template)
const bgInk = await cdp.eval(`(() => {
  const c = document.querySelector('.page-view canvas')
  const ctx = c.getContext('2d')
  const d = ctx.getImageData(0, 0, c.width, c.height).data
  let dark = 0
  for (let i = 0; i < d.length; i += 4) { if (d[i] < 200 && d[i + 3] > 0) dark++ }
  return { dark, total: d.length / 4 }
})()`)
check('PDF page rasterised onto the background canvas', bgInk.dark > 500, `${bgInk.dark} dark px of ${bgInk.total}`)
await cdp.shot('10-pdf-page')

// annotate the PDF
const view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`)
const pts = []
for (let i = 0; i <= 24; i++) pts.push({ x: view.left + view.width * (0.2 + 0.02 * i), y: view.top + view.height * (0.3 + 0.012 * Math.sin(i)) })
await cdp.mouse('mousePressed', pts[0].x, pts[0].y, { pointerType: 'pen', force: 0.7 })
for (const p of pts.slice(1)) { await cdp.mouse('mouseMoved', p.x, p.y, { pointerType: 'pen', force: 0.7 }); await sleep(10) }
await cdp.mouse('mouseReleased', pts[pts.length - 1].x, pts[pts.length - 1].y, { pointerType: 'pen', force: 0.7 })
await sleep(1200)
const strokes = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages', 'readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const nbId = location.hash.replace('#/nb/', '')
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`)
check('ink annotates the PDF page', strokes >= 1, `${strokes} stroke(s)`)
await cdp.shot('11-pdf-annotated')

// second page navigation (if the PDF has more than one page)
const navText = await cdp.eval('document.querySelector(".page-label")?.textContent?.trim() || ""')
if (/\/ [2-9]/.test(navText)) {
  const b = JSON.parse(await cdp.eval(`(() => { const el = [...document.querySelectorAll('.nav-btn')].find((e) => /Next page/.test(e.getAttribute('title') || '')); const r = el.getBoundingClientRect(); return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2}) })()`))
  await cdp.mouse('mousePressed', b.x, b.y); await cdp.mouse('mouseReleased', b.x, b.y)
  await sleep(1500)
  const pg2 = await cdp.eval(`(() => { const c = document.querySelectorAll('.page-view canvas')[0]; const ctx = c.getContext('2d'); const d = ctx.getImageData(0, 0, c.width, c.height).data; let dark = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 200 && d[i + 3] > 0) dark++; return dark })()`)
  check('second PDF page rasterised too', pg2 > 500, `${pg2} dark px`)
  await cdp.shot('12-pdf-page2')
}

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
