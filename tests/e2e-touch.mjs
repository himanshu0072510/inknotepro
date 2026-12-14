// Touch input e2e: finger drawing, palm rejection, two-finger pan, pinch zoom.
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
    if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params?.exceptionDetails?.exception?.description)
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async touchStart(pts) { return this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts.map(tp) }) }
  async touchMove(pts) { return this.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts.map(tp) }) }
  async touchEnd() { return this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) }
  async mouse(type, x, y) { await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }) }
  async clickText(re) {
    const box = await this.eval(`(() => {
      const rx = new RegExp(${JSON.stringify(re)}, 'i')
      const el = [...document.querySelectorAll('button')].find((e) => {
        const label = (e.getAttribute('title') || '') + ' ' + (e.textContent || '')
        return rx.test(label.replace(/\\s+/g, ' ').trim()) && e.offsetParent !== null
      })
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: ((el.getAttribute('title') || '') + ' ' + (el.textContent || '')).trim().slice(0, 40) }
    })()`)
    if (!box) throw new Error('button not found: ' + re)
    await this.mouse('mousePressed', box.x, box.y)
    await this.mouse('mouseReleased', box.x, box.y)
    await sleep(250)
    return box.label
  }
}
const tp = (p, i) => ({ x: p.x, y: p.y, id: i + 1, force: 0.5 })

/** Synthetic touch pointer with a chosen contact size (used for palm-rejection checks). */
async function syntheticTouchDrag(cdp, points, width) {
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    if (!window.__origSPC) { window.__origSPC = Element.prototype.setPointerCapture; Element.prototype.setPointerCapture = function () {} }
    const mk = (type, p) => new PointerEvent(type, {
      pointerId: 91, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true,
      clientX: p.x, clientY: p.y, width: ${width}, height: ${width}, pressure: 0.5, buttons: 1,
    })
    el.dispatchEvent(mk('pointerdown', ${JSON.stringify(points[0])}))
    return true
  })()`)
  for (const p of points.slice(1)) {
    await cdp.eval(`(() => {
      const el = document.querySelector('.page-view')
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 91, pointerType: 'touch', isPrimary: true, bubbles: true, clientX: ${p.x}, clientY: ${p.y}, width: ${width}, height: ${width}, pressure: 0.5, buttons: 1 }))
      return true
    })()`)
    await sleep(10)
  }
  await cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    const last = ${JSON.stringify(points[points.length - 1])}
    el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 91, pointerType: 'touch', isPrimary: true, bubbles: true, clientX: last.x, clientY: last.y, width: ${width}, height: ${width} }))
    return true
  })()`)
  await sleep(400)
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
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
await sleep(1500)

// open the most recently touched notebook, else create one
const nbId = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  return nbs.length ? nbs.sort((a, b) => b.updatedAt - a.updatedAt)[0].id : null
})()`)
if (nbId) {
  await cdp.eval(`location.hash = '#/nb/${nbId}'`)
  await sleep(1600)
} else {
  await cdp.clickText('New Notebook')
  await sleep(400)
  await cdp.clickText('Create notebook')
  await sleep(1400)
}
check('editor open', await cdp.eval('!!document.querySelector(".page-view")'))
// The app opens the page filled to the screen; this suite writes in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(600)

let view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`)
// the page may have moved (a finger scrolls it when finger drawing is off), so the view is
// read again before the gestures that need to know where the page is
const readView = async () => { view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`) }
const transform = `getComputedStyle(document.querySelector('.page-transform')).transform`
const inkPixels = `(() => { const c = document.querySelectorAll('.page-view canvas')[1]; const ctx = c.getContext('2d'); const d = ctx.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 20) n++; return n })()`
const strokeCount = `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.reduce((n, p) => n + p.strokes.length, 0)
})()`

// 1. finger drawing starts off: a finger on the page is a hand resting on it, not a request
// for ink, so a finger drag leaves the page alone
const f0 = { x: view.left + view.width * 0.3, y: view.top + view.height * 0.72 }
const m0 = await cdp.eval(strokeCount)
await cdp.touchStart([tp(f0, 0)])
for (let i = 1; i <= 10; i++) await cdp.touchMove([tp({ x: f0.x + i * 3, y: f0.y }, 0)])
await cdp.touchEnd()
await sleep(900)
const m1 = await cdp.eval(strokeCount)
check('a finger draws nothing while finger drawing is off', m1 === m0, `${m0} → ${m1} strokes`)
const offAtStart = await cdp.eval(`document.querySelector('.icon-btn[title*="Finger"]')?.getAttribute('title')`)
check('and the hand button says so', /off/i.test(offAtStart || ''), offAtStart || '')

// 2. the hand button switches finger drawing on, and then a finger draws
await cdp.clickText('Finger drawing')
await sleep(300)
const on = await cdp.eval(`document.querySelector('.icon-btn[title*="Finger"]')?.getAttribute('title')`)
check('the hand button switches finger drawing on', /on/i.test(on || ''), on || '')
const f1 = { x: view.left + view.width * 0.35, y: view.top + view.height * 0.8 }
await cdp.touchStart([tp(f1, 0)])
for (let i = 1; i <= 12; i++) await cdp.touchMove([tp({ x: f1.x + i * 10, y: f1.y + i * 2 }, 0)])
await cdp.touchEnd()
await sleep(900)
const m2 = await cdp.eval(strokeCount)
check('with finger drawing on, a finger drag draws ink', m2 === m1 + 1, `${m1} → ${m2} strokes`)

// 3. palm-sized contact is rejected (80 px contact area)
const p0 = { x: view.left + view.width * 0.6, y: view.top + view.height * 0.8 }
await syntheticTouchDrag(cdp, [{ x: p0.x, y: p0.y }, ...Array.from({ length: 10 }, (_, i) => ({ x: p0.x + (i + 1) * 10, y: p0.y }))], 80)
await sleep(600)
const m3 = await cdp.eval(strokeCount)
check('palm-sized contact does not draw', m3 === m2, `${m2} → ${m3} strokes`)

// 4. and off again → a finger drag does not draw
await cdp.clickText('Finger drawing')
await sleep(300)
const off = await cdp.eval(`document.querySelector('.icon-btn[title*="Finger"]')?.getAttribute('title')`)
check('finger drawing toggled off', /off/i.test(off || ''), off || '')
const f2 = { x: view.left + view.width * 0.35, y: view.top + view.height * 0.85 }
await cdp.touchStart([tp(f2, 0)])
for (let i = 1; i <= 10; i++) await cdp.touchMove([tp({ x: f2.x + i * 3, y: f2.y }, 0)])
await cdp.touchEnd()
await sleep(700)
const m4 = await cdp.eval(strokeCount)
check('finger drawing off → no ink', m4 === m3, `${m3} → ${m4} strokes`)
// back on again for the rest of the suite (the flick below needs a finger to mark with)
await cdp.clickText('Finger drawing')
await sleep(300)
await readView()

// 4. two-finger pan
const a0 = { x: view.left + view.width * 0.4, y: view.top + view.height * 0.45 }
const b0 = { x: view.left + view.width * 0.5, y: view.top + view.height * 0.45 }
const t0 = await cdp.eval(transform)
await cdp.touchStart([tp(a0, 0), tp(b0, 1)])
for (let i = 1; i <= 8; i++) {
  await cdp.touchMove([tp({ x: a0.x + i * 14, y: a0.y + i * 7 }, 0), tp({ x: b0.x + i * 14, y: b0.y + i * 7 }, 1)])
  await sleep(10)
}
await cdp.touchEnd()
await sleep(400)
const t1 = await cdp.eval(transform)
check('two-finger drag pans', t0 !== t1, `${t0} → ${t1}`)
await cdp.shot('13-touch-pan')

// 5. pinch: fingers 120px apart → 240px apart should double the zoom
await readView()
const z0 = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
const c0 = { x: view.left + 400, y: view.top + 300 }
await cdp.touchStart([tp({ x: c0.x - 60, y: c0.y }, 0), tp({ x: c0.x + 60, y: c0.y }, 1)])
for (let i = 1; i <= 12; i++) {
  await cdp.touchMove([tp({ x: c0.x - 60 - i * 5, y: c0.y }, 0), tp({ x: c0.x + 60 + i * 5, y: c0.y }, 1)])
  await sleep(10)
}
await cdp.touchEnd()
await sleep(700)
const z1 = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
const p0n = parseInt(z0)
const p1n = parseInt(z1)
check('pinch scales zoom ~2×', Math.abs(p1n / p0n - 2) < 0.35, `${z0} → ${z1}`)
await cdp.shot('14-touch-zoom')

// 6. pinch back in
await cdp.touchStart([tp({ x: c0.x - 120, y: c0.y }, 0), tp({ x: c0.x + 120, y: c0.y }, 1)])
for (let i = 1; i <= 12; i++) {
  await cdp.touchMove([tp({ x: c0.x - 120 + i * 5, y: c0.y }, 0), tp({ x: c0.x + 120 - i * 5, y: c0.y }, 1)])
  await sleep(10)
}
await cdp.touchEnd()
await sleep(700)
const z2 = await cdp.eval('document.querySelector(".zoom-label")?.textContent || ""')
check('pinch in shrinks zoom', parseInt(z2) < parseInt(z1), `${z1} → ${z2}`)

// 7. with finger drawing on, a fast vertical flick turns the page instead of marking it. The
// gesture has to land inside the flick window (a quarter of a second), which round-tripping a
// move at a time cannot do — so the whole thing is dispatched in one go.
await cdp.clickText('Page manager')
await sleep(700)
const pageShown = `(() => { const n = document.querySelector('.thumb.active .thumb-num'); return n ? n.textContent.trim() : '' })()`
const flickFrom = await cdp.eval(pageShown)
const n4 = await cdp.eval(strokeCount)
await cdp.clickText('Add page')
await sleep(1000)
const added = await cdp.eval(pageShown)
check('a page was added to flick back from', added !== '' && added !== flickFrom, `${flickFrom} → ${added}`)
await cdp.clickText('Fit to screen') // with the panel open, so the fitted page really does fit
await sleep(700)

async function fastFlick(cdp, x, y0, dy, steps = 6) {
  return cdp.eval(`(() => {
    const el = document.querySelector('.page-view')
    if (!window.__origSPC) { window.__origSPC = Element.prototype.setPointerCapture; Element.prototype.setPointerCapture = function () {} }
    const mk = (type, y) => new PointerEvent(type, { pointerId: 97, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true, clientX: ${x}, clientY: y, width: 12, height: 12, pressure: 0.5, buttons: 1 })
    el.dispatchEvent(mk('pointerdown', ${y0}))
    for (let i = 1; i <= ${steps}; i++) el.dispatchEvent(mk('pointermove', ${y0} + ${dy} * i / ${steps}))
    el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 97, pointerType: 'touch', isPrimary: true, bubbles: true, clientX: ${x}, clientY: ${y0} + ${dy}, width: 12, height: 12 }))
    return true
  })()`)
}

// a finger dragged down brings the page above back into view, exactly as a two-finger scroll does
await fastFlick(cdp, view.left + view.width * 0.5, view.top + view.height * 0.25, 192)
await sleep(1000)
const flickTo = await cdp.eval(pageShown)
const n5 = await cdp.eval(strokeCount)
check('a fast vertical flick turns the page instead of marking', flickTo === flickFrom && n5 === n4, `page ${added} → ${flickTo}, ${n4} → ${n5} strokes`)
await cdp.shot('15-touch-flick')

// 8. and a slow vertical drag is still a written line: the flick test has to stay narrow
const s0 = { x: view.left + view.width * 0.35, y: view.top + view.height * 0.3 }
await cdp.touchStart([tp(s0, 0)])
await sleep(320)
for (let i = 1; i <= 8; i++) {
  await cdp.touchMove([tp({ x: s0.x + 2, y: s0.y + i * 22 }, 0)])
  await sleep(12)
}
await cdp.touchEnd()
await sleep(900)
const n6 = await cdp.eval(strokeCount)
check('a slow vertical drag is still a stroke', n6 === n5 + 1, `${n5} → ${n6} strokes`)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
