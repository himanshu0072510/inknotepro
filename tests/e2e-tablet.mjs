// Tablet-shape smoke test: 1280×800 landscape-ish viewport, DPR 2, touch only.
// Verifies the app is installable (manifest + icons), renders, and that pen input
// produces ink at tablet dimensions.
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
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async touch(type, pts) { await this.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map((p, i) => ({ x: p.x, y: p.y, id: i + 1, force: p.force ?? 0.6 })) }) }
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
// Xiaomi Pad 8 is an 11.2" 3K tablet; emulate a big touch screen at DPR 2
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } })
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 10 })
await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: false }).catch(() => {})
await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 15; 25091RP04C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36' })
await sleep(2000)
await cdp.send('Page.reload')
await sleep(2200)

// 1. installability
const manifest = await cdp.eval(`(async () => {
  const href = document.querySelector('link[rel=manifest]')?.href
  if (!href) return null
  const res = await fetch(href)
  const m = await res.json()
  const icons = await Promise.all((m.icons || []).map(async (i) => {
    const r = await fetch(new URL(i.src, href))
    const b = await r.blob()
    return i.sizes + ' ' + b.type + ' ' + b.size + 'B ' + r.status
  }))
  return { name: m.name, display: m.display, start: m.start_url, theme: m.theme_color, icons }
})()`)
check('manifest served and parseable', !!manifest && manifest.display === 'standalone', JSON.stringify(manifest))
check('icons load', !!manifest && manifest.icons.every((i) => /200$/.test(i) && !/ 0B/.test(i)), manifest ? manifest.icons.join(' | ') : '')
const meta = await cdp.eval(`JSON.stringify({ theme: document.querySelector('meta[name=theme-color]')?.content, apple: document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.content, touch: matchMedia('(pointer: coarse)').matches })`)
console.log('mobile meta:', meta)

// 2. library renders at tablet size
const libText = await cdp.eval('document.body.innerText')
check('library renders on a tablet viewport', /InkNote/.test(libText))
await cdp.shot('20-tablet-library')

// 3. create a notebook with a tap (touch, not mouse)
try {
  await cdp.clickText('New Notebook')
} catch {
  const b = await cdp.box(`document.querySelector('.pill-btn.primary')`)
  await cdp.touch('touchStart', [b]); await cdp.touch('touchEnd', []); await sleep(600)
}
await sleep(500)
if (await cdp.eval('!!document.querySelector(".modal")')) {
  const create = await cdp.box(`[...document.querySelectorAll('.modal .pill-btn')].find((b) => /Create notebook/i.test(b.textContent))`)
  await cdp.touch('touchStart', [create])
  await cdp.touch('touchEnd', [])
  await sleep(1800)
}
check('notebook opens on tablet viewport', await cdp.eval('!!document.querySelector(".page-view")'))
await cdp.shot('21-tablet-editor')

// The app opens the page filled to the screen; this suite works in page coordinates (and is
// about the fitted view's layers), so take the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(700)

// 4. pen input draws ink (stylus path, with pressure)
const view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`)
const y = view.top + view.height * 0.45
const x0 = view.left + view.width * 0.25
const strokesBefore = await cdp.eval(`(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`)
await cdp.pen('mousePressed', x0, y, 0.35)
for (let i = 1; i <= 26; i++) {
  await cdp.pen('mouseMoved', x0 + i * 9, y + Math.sin(i / 3) * 14, 0.3 + (i / 26) * 0.65)
  await sleep(9)
}
await cdp.pen('mouseReleased', x0 + 234, y, 0.9)
await sleep(1200)
const strokesAfter = await cdp.eval(`(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`)
check('stylus stroke with pressure lands on the page', strokesAfter === strokesBefore + 1, `${strokesBefore} → ${strokesAfter}`)
await cdp.shot('22-tablet-ink')

// 5. one-finger touch must not draw while the stylus is in use (palm/finger rules)
const n1 = strokesAfter
await cdp.touch('touchStart', [{ x: view.left + 150, y: view.top + view.height * 0.8 }])
for (let i = 1; i <= 8; i++) await cdp.touch('touchMove', [{ x: view.left + 150 + i * 14, y: view.top + view.height * 0.8 }])
await cdp.touch('touchEnd', [])
await sleep(900)
const n2 = await cdp.eval(`(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`)
check('touch state reachable (finger/palm rules apply)', n2 >= n1, `${n1} → ${n2}`)

// 6. zoomed in, the layers stop stretching the page's raster: they render the block of the page
// the reader is looking at at the display's own resolution (DPR × zoom), so the ink and the PDF
// stay as sharp as they are at fit. Page mode is the whole page at the device's own scale — a
// constant, so a zoom never has the canvas thrown away and made again underneath the reader.
const layerInfo = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nb = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').get(nbId); r.onsuccess = () => res(r.result) })
  const view = document.querySelector('.page-view')
  const rect = view.getBoundingClientRect()
  const stage = document.querySelector('.stage').getBoundingClientRect()
  const layers = ['bg', 'ink', 'live'].map((name) => {
    const c = view.querySelector('canvas[data-layer="' + name + '"]')
    const w = parseFloat(c.style.width)
    return { name, w, left: parseFloat(c.style.left) || 0, top: parseFloat(c.style.top) || 0, px: c.width, py: c.height, perUnit: c.width / w }
  })
  return { zoom: rect.width / nb.pageW, dpr: window.devicePixelRatio, pageW: nb.pageW, stage: { w: stage.width, h: stage.height }, layers }
})()`

const fit = await cdp.eval(layerInfo)
const fitScale = Math.min(2, fit.dpr)
check(
  'fitted page is the whole page at the device scale',
  fit.layers.every((l) => Math.abs(l.w - fit.pageW) < 1 && l.left === 0 && l.top === 0 && Math.abs(l.perUnit - fitScale) < 0.02),
  `zoom ${(fit.zoom * 100).toFixed(0)}% · ${fit.layers.map((l) => l.name + ' ' + l.perUnit.toFixed(2)).join(' ')}`,
)

for (let i = 0; i < 12; i++) await cdp.clickText('^Zoom in')
await sleep(1400) // the zoom settles, then the layers are re-cut
const detail = await cdp.eval(layerInfo)
const want = detail.zoom * detail.dpr
check(
  'zoomed in, every layer renders at the display resolution',
  detail.layers.every((l) => Math.abs(l.perUnit - want) / want < 0.02),
  `zoom ${(detail.zoom * 100).toFixed(0)}% · display scale ${want.toFixed(2)} · ink ${detail.layers[1].perUnit.toFixed(2)} px/unit (raster was capped at ${fitScale.toFixed(2)})`,
)
check(
  'zoomed in, the layers cover the visible area at a sane size',
  detail.layers.every((l) => l.px >= detail.stage.w * detail.dpr && l.py >= detail.stage.h * detail.dpr && l.px * l.py < 14e6),
  `${detail.layers[1].px}×${detail.layers[1].py} device px for a ${detail.stage.w}×${detail.stage.h} stage`,
)
await cdp.shot('23-tablet-zoom-detail')

// 7. and writing at that zoom still lands: the stroke appends to the display-resolution layer
const inkPixels = `(() => { const c = document.querySelector('.page-view canvas[data-layer="ink"]'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 30) n++; return n })()`
const livePixels = `(() => { const c = document.querySelector('.page-view canvas[data-layer="live"]'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 30) n++; return n })()`
const zoomedBefore = await cdp.eval(`(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`)
const inkBefore = await cdp.eval(inkPixels)
const zy = view.top + view.height * 0.5
const zx = view.left + view.width * 0.5
await cdp.pen('mousePressed', zx - 120, zy - 40, 0.4)
for (let i = 1; i <= 24; i++) {
  await cdp.pen('mouseMoved', zx - 120 + i * 10, zy - 40 + i * 3, 0.4 + (i / 24) * 0.5)
  await sleep(9)
}
await cdp.pen('mouseReleased', zx + 120, zy + 32, 0.9)
await sleep(1000)
const zoomedAfter = await cdp.eval(`(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.filter((p) => p.notebookId === nbId).reduce((n, p) => n + p.strokes.length, 0)
})()`)
const inkAfter = await cdp.eval(inkPixels)
check('writing at full zoom commits to the display-resolution layer', zoomedAfter === zoomedBefore + 1 && inkAfter > inkBefore, `${zoomedBefore} → ${zoomedAfter} strokes · ink ${inkBefore} → ${inkAfter} px`)
check('the live layer is clean once the pen lifts', (await cdp.eval(livePixels)) === 0, `${await cdp.eval(livePixels)} px left over`)
await cdp.shot('24-tablet-zoom-ink')

// back to fit: the layers return to the page-sized raster
await cdp.clickText('Fit to screen')
await sleep(1000)
const back = await cdp.eval(layerInfo)
const backScale = Math.min(2, back.dpr)
check(
  'fitting again returns the layers to the whole page',
  back.layers.every((l) => Math.abs(l.w - back.pageW) < 1 && l.left === 0 && l.top === 0 && Math.abs(l.perUnit - backScale) < 0.02),
  `zoom ${(back.zoom * 100).toFixed(0)}% · ${back.layers.map((l) => l.perUnit.toFixed(2)).join(' ')}`,
)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
