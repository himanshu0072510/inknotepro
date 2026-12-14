// Library management + persistence: create, rename, duplicate, delete, survive reload.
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
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async mouse(type, x, y) { await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }) }
  async click(x, y) { await this.mouse('mousePressed', x, y); await this.mouse('mouseReleased', x, y); await sleep(220) }
  async box(selectorExpr) {
    return JSON.parse(await this.eval(`(() => { const el = ${selectorExpr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, text: (el.textContent || '').trim().slice(0, 50) }) })()`))
  }
  async clickText(re) {
    const b = await this.box(`[...document.querySelectorAll('button')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('button not found: ' + re)
    await this.click(b.x, b.y)
    return b.text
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
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1600)

const count = async () => (await cdp.eval(`document.querySelectorAll('.nb-card').length`))
const titles = async () => cdp.eval(`JSON.stringify([...document.querySelectorAll('.nb-card')].map((e) => e.querySelector('.nb-title, h3, .nb-name')?.textContent?.trim() || e.textContent.trim().split('\\n')[0]))`)
const before = await count()
console.log('existing notebooks:', before, await titles())

// create with a title
await cdp.clickText('New Notebook')
await sleep(500)
await cdp.eval(`(() => {
  const i = document.querySelector('.modal input')
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  set.call(i, 'Physics Notes')
  i.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(200)
await cdp.clickText('Create notebook')
await sleep(1600)
check('editor opens for the new notebook', await cdp.eval('!!document.querySelector(".page-view")'))
// The app opens the page filled to the screen; these checks work in page coordinates, so take
// the whole page first (Fit to screen).
await cdp.clickText('Fit to screen')
await sleep(600)
const title = await cdp.eval('document.querySelector("input.title-input")?.value ?? ""')
check('notebook title applied', /Physics Notes/.test(title), title)

// draw one stroke, then go back to the library
const view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`)
const y0 = view.top + view.height * 0.4
await cdp.mouse('mousePressed', view.left + 100, y0)
for (let i = 1; i <= 20; i++) await cdp.mouse('mouseMoved', view.left + 100 + i * 12, y0 + Math.sin(i / 3) * 12)
await cdp.mouse('mouseReleased', view.left + 340, y0)
await sleep(900)
await cdp.clickText('Back to library')
await sleep(1200)
check('back in library', await cdp.eval('!!document.querySelector(".library")'))
const afterCreate = await count()
check('notebook appears in the library', afterCreate === before + 1, `${before} → ${afterCreate}`)

// reload: the notebook and its ink must survive
await cdp.send('Page.reload')
await sleep(2200)
const afterReload = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  const nb = nbs.find((n) => n.title === 'Physics Notes')
  if (!nb) return null
  const pages = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return { strokes: pages.filter((p) => p.notebookId === nb.id).reduce((n, p) => n + p.strokes.length, 0), pages: nb.pageIds.length }
})()`)
check('ink persisted across reload', !!afterReload && afterReload.strokes >= 1, JSON.stringify(afterReload))

// rename via the card menu
const card = await cdp.box(`[...document.querySelectorAll('.nb-card')].find((c) => /Physics Notes/.test(c.textContent))`)
await cdp.click(card.x, card.y) // opens the notebook — go back after
await sleep(1200)
await cdp.clickText('Back to library')
await sleep(900)
const menu = await cdp.box(`document.querySelector('.nb-card .nb-menu-wrap button, .nb-card .nb-menu')`)
if (menu) {
  await cdp.click(menu.x, menu.y)
  await sleep(300)
  const renamed = await cdp.clickText('Rename').catch(() => null)
  if (renamed !== null) {
    await sleep(400)
    await cdp.eval(`(() => {
  const i = document.querySelector('.modal input')
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  set.call(i, 'Physics Notes v2')
  i.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
    await sleep(200)
    const modalBtn = await cdp.box(`[...document.querySelectorAll('.modal .pill-btn.primary')].find((b) => /rename/i.test(b.textContent))`)
    if (!modalBtn) throw new Error('rename dialog button missing')
    await cdp.click(modalBtn.x, modalBtn.y)
    await sleep(1000)
    const list = await titles()
    check('rename updates the card', /Physics Notes v2/.test(list), list)
  } else check('rename menu item present', false)
} else check('card menu button present', false)
await cdp.shot('15-library')

// duplicate
const dupSrc = await cdp.box(`[...document.querySelectorAll('.nb-card')].find((c) => /Physics Notes/.test(c.textContent))`)
const dupMenu = await cdp.box(`[...document.querySelectorAll('.nb-card .nb-menu-wrap button, .nb-card .nb-menu')].find((b) => b.offsetParent !== null)`)
const cntBeforeDup = await count()
if (dupMenu) {
  await cdp.click(dupMenu.x, dupMenu.y)
  await sleep(300)
  await cdp.clickText('Duplicate')
  await sleep(1800)
  const cntAfterDup = await count()
  check('duplicate creates a copy', cntAfterDup === cntBeforeDup + 1, `${cntBeforeDup} → ${cntAfterDup}`)
} else check('duplicate control present', false)

// delete (window.confirm stubbed to accept)
const cntBeforeDel = await count()
const delMenu = await cdp.box(`[...document.querySelectorAll('.nb-card .nb-menu-wrap button, .nb-card .nb-menu')].find((b) => b.offsetParent !== null)`)
if (delMenu) {
  await cdp.click(delMenu.x, delMenu.y)
  await sleep(300)
  await cdp.eval(`window.confirm = () => true`)
  await cdp.clickText('Delete')
  await sleep(1500)
  const cntAfterDel = await count()
  check('delete removes a notebook', cntAfterDel === cntBeforeDel - 1, `${cntBeforeDel} → ${cntAfterDel}`)
} else check('delete control present', false)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
// leave the debug browser tidy: tabs left open across runs pile up and stall screenshots
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
