// Stress: rapid zoom / page changes on a PDF page must not wedge the pdf.js renderer.
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = 'http://127.0.0.1:5175/'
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
  async click(x, y) { await this.mouse('mousePressed', x, y); await this.mouse('mouseReleased', x, y) }
  async box(selExpr) { return JSON.parse(await this.eval(`(() => { const el = ${selExpr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) })()`)) }
  async clickText(re) {
    const b = await this.box(`[...document.querySelectorAll('button')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('button not found: ' + re)
    await this.click(b.x, b.y)
    await sleep(Number(process.env.CLICK_GAP ?? 30))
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
await cdp.send('DOM.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false })
await sleep(1600)

// import a multi-page PDF so page switching is exercised
const doc = await cdp.send('DOM.getDocument', { depth: -1 })
const input = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' })
await cdp.send('DOM.setFileInputFiles', { files: [process.env.PDF || '/tmp/opencode/multipage.pdf'], nodeId: input.nodeId })
await sleep(4500)
check('PDF notebook opened', /^#\/nb\//.test(await cdp.eval('location.hash')), await cdp.eval('location.hash'))
// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(600)
const pageCount = await cdp.eval('document.querySelector(".page-label")?.textContent?.trim() || ""')
console.log('pages:', pageCount)

const bgDark = `(() => { const c = document.querySelectorAll('.page-view canvas')[0]; const ctx = c.getContext('2d'); const d = ctx.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 200 && d[i + 3] > 0) n++; return n })()`

// 1. hammer the zoom controls (each click changes renderScale, re-rasterising the PDF)
for (let i = 0; i < 14; i++) await cdp.clickText('Zoom in')
for (let i = 0; i < 6; i++) await cdp.clickText('Fit to screen')
for (let i = 0; i < 10; i++) await cdp.clickText('Zoom out')
for (let i = 0; i < 6; i++) await cdp.clickText('Fit to screen')
await sleep(2500)
const dark1 = await cdp.eval(bgDark)
check('PDF still rasterised after rapid zooming', dark1 > 300, `${dark1} dark px`)
check('no renderer errors during zoom storm', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' || '))

// 2. hammer page navigation
const nav = await cdp.box(`[...document.querySelectorAll('.nav-btn')].find((e) => /Next page/.test(e.getAttribute('title') || ''))`)
for (let i = 0; i < 8; i++) { await cdp.click(nav.x, nav.y); await sleep(60) }
const back = await cdp.box(`[...document.querySelectorAll('.nav-btn')].find((e) => /Previous page/.test(e.getAttribute('title') || ''))`)
for (let i = 0; i < 6; i++) { await cdp.click(back.x, back.y); await sleep(60) }
await sleep(2500)
const dark2 = await cdp.eval(bgDark)
check('PDF rasterised after rapid page switching', dark2 > 300, `${dark2} dark px`)
check('no renderer errors during page storm', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' || '))

// 3. wheel-zoom at cursor while the page is still settling, then draw
await cdp.eval('document.querySelector(".stage").dispatchEvent(new WheelEvent("wheel", { deltaY: -400, ctrlKey: true, clientX: 600, clientY: 400, bubbles: true, cancelable: true }))')
for (let i = 0; i < 5; i++) {
  await cdp.eval('document.querySelector(".stage").dispatchEvent(new WheelEvent("wheel", { deltaY: -300, ctrlKey: true, clientX: 600, clientY: 400, bubbles: true, cancelable: true }))')
  await sleep(40)
}
const view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`)
const y0 = view.top + view.height * 0.5
await cdp.mouse('mousePressed', view.left + 80, y0, { pointerType: 'pen', force: 0.6 })
for (let i = 1; i <= 20; i++) { await cdp.mouse('mouseMoved', view.left + 80 + i * 14, y0 + Math.sin(i / 2) * 10, { pointerType: 'pen', force: 0.6 }); await sleep(8) }
await cdp.mouse('mouseReleased', view.left + 360, y0, { pointerType: 'pen', force: 0.6 })
await sleep(1200)
const strokes = await cdp.eval(`(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`)
check('ink still lands on the PDF page after the storm', strokes >= 1, `${strokes} stroke(s)`)
check('no errors overall', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
await cdp.shot('16-pdf-stress')
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
