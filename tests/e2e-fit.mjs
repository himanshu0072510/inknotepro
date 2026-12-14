// View e2e: opening a notebook — created or imported from a PDF — fills the screen with the
// page. The paper runs edge to edge and past the bottom of the window, so no dead space sits
// around it; Fit to screen lays the whole page out instead, clear of the floating chrome (the
// tool pill, the page nav), and Fill screen goes back to filling the window. The same holds on
// a tablet, and the placement follows the screen: rotating refits while the reader has not
// taken the zoom over, a soft keyboard resize does not rescale the page mid-rename, and
// leaving the field restores the fit.
//
// The PDF section needs a real PDF (PDF=<file> or /tmp/opencode/multipage.pdf) and skips
// cleanly without one.
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const PDF = process.env.PDF || '/tmp/opencode/multipage.pdf'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await mkdir(OUT, { recursive: true })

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
  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(220)
  }
  async box(selExpr) {
    return JSON.parse(await this.eval(`(() => { const el = ${selExpr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) })()`))
  }
  async clickText(re) {
    const b = await this.box(`[...document.querySelectorAll('button')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('button not found: ' + re)
    await this.click(b.x, b.y)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }
/** the title of the imported PDF fixture, deleted again at the end */
let importedTitle = ''

/**
 * What the reader sees: the page rect against the stage and the top of the floating chrome
 * (whichever of the tool pill / page nav reaches highest).
 */
const GEOM = `(() => {
  const stage = document.querySelector('.stage')
  const page = document.querySelector('.page-view')
  if (!stage || !page) return 'null'
  const s = stage.getBoundingClientRect(), p = page.getBoundingClientRect()
  const chromeTop = ['.toolbar-bottom', '.page-nav']
    .map((sel) => document.querySelector(sel)?.getBoundingClientRect())
    .filter((r) => r && r.width > 0 && r.height > 0 && r.top > s.top)
    .reduce((min, r) => Math.min(min, r.top), innerHeight)
  return JSON.stringify({
    winW: innerWidth, winH: innerHeight, stageTop: s.top,
    page: { left: p.left, right: p.right, top: p.top, bottom: p.bottom, w: p.width, h: p.height },
    chromeTop,
    gapLeft: p.left, gapRight: innerWidth - p.right, gapTop: p.top - s.top, gapBottom: chromeTop - p.bottom,
    zoom: (document.querySelector('.zoom-label')?.textContent || '').trim(),
  })
})()`

const geom = async (cdp) => JSON.parse(await cdp.eval(GEOM))
const centred = (g) => Math.abs(g.gapLeft - g.gapRight) <= 1
const clear = (g) => g.gapLeft >= -0.5 && g.gapRight >= -0.5 && g.gapTop >= -0.5 && g.gapBottom >= -0.5
/** the page fills the band between the toolbar and the floating chrome, not a corner of it */
const fills = (g) => g.gapTop <= 20 && g.gapBottom <= 20

async function newTab(metrics, touch = false) {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
  const cdp = await CDP.open(t.webSocketDebuggerUrl)
  await cdp.send('Page.enable'); await cdp.send('Page.bringToFront')
  await cdp.send('Runtime.enable'); await cdp.send('DOM.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', metrics)
  if (touch) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 10 })
  await sleep(1600)
  return { cdp, t }
}

async function createNotebook(cdp, title) {
  await cdp.clickText('New Notebook')
  await sleep(500)
  await cdp.eval(`(() => {
    const i = document.querySelector('.modal input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(i, ${JSON.stringify(title)})
    i.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(200)
  await cdp.clickText('Create notebook')
  await sleep(2600)
}

/** One summary of the four ways an opened page must sit on the screen. */
function checkFitted(cdp, label, g, extra = () => true) {
  check(`${label}: whole page visible`, clear(g), `gaps l${g.gapLeft.toFixed(0)} r${g.gapRight.toFixed(0)} t${g.gapTop.toFixed(0)} b${g.gapBottom.toFixed(0)}`)
  check(`${label}: page fills the screen down to the chrome`, fills(g) && extra(g), `t${g.gapTop.toFixed(0)} b${g.gapBottom.toFixed(0)} page ${Math.round(g.page.w)}×${Math.round(g.page.h)} in ${g.winW}×${g.winH}`)
  check(`${label}: page centred`, centred(g), `l${g.gapLeft.toFixed(1)} r${g.gapRight.toFixed(1)}`)
}

/** How an *opened* page must sit: the paper takes the window's width edge to edge with no dead
 *  space at its sides, starts at the top of the stage, and runs past the bottom of the window. */
function checkFilled(cdp, label, g) {
  const noDeadSpace = g.gapLeft <= 1 && g.gapRight <= 1 && g.gapTop <= 1
  check(`${label}: paper takes the window's full width`, noDeadSpace, `gaps l${g.gapLeft.toFixed(0)} r${g.gapRight.toFixed(0)} t${g.gapTop.toFixed(0)}, page ${Math.round(g.page.w)} of ${g.winW} wide`)
  check(`${label}: paper carries on past the bottom of the screen`, g.page.bottom > g.chromeTop + 20, `page ends at ${Math.round(g.page.bottom)}, chrome starts at ${Math.round(g.chromeTop)} in a ${g.winH}-tall window`)
}

try {
  /* ------------------------------ desktop ------------------------------- */

  const { cdp, t } = await newTab({ width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
  check('library renders', await cdp.eval('!!document.querySelector(".library")'))

  await createNotebook(cdp, 'Fit Check')
  check('editor opens for the new notebook', await cdp.eval('!!document.querySelector(".page-view")'))
  checkFilled(cdp, 'a created notebook', await geom(cdp))
  await cdp.shot('70-fill-created')

  if (existsSync(PDF)) {
    await cdp.clickText('Back to library')
    await sleep(1200)
    const doc = await cdp.send('DOM.getDocument', { depth: -1 })
    const input = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' })
    await cdp.send('DOM.setFileInputFiles', { files: [PDF], nodeId: input.nodeId })
    await sleep(4200)
    check('the import opened its notebook', /^#\/nb\//.test(await cdp.eval('location.hash')))
    checkFilled(cdp, 'an imported PDF', await geom(cdp))
    importedTitle = await cdp.eval('document.querySelector("input.title-input")?.value || ""')
    await cdp.shot('71-fill-pdf')
  } else {
    console.log('note: no PDF at ' + PDF + ' — skipping the import checks')
  }

  // zoom away, then Fit to screen: the whole page, laid out where the reader can see all of it
  for (let i = 0; i < 3; i++) await cdp.clickText('Zoom in')
  await sleep(400)
  await cdp.clickText('Fit to screen')
  await sleep(500)
  checkFitted(cdp, 'the Fit to screen button', await geom(cdp))
  await cdp.shot('72-fit-created')

  // ...and Fill screen takes the window back
  await cdp.clickText('Fill screen')
  await sleep(500)
  checkFilled(cdp, 'the Fill screen button', await geom(cdp))

  /* ------------------------------- tablet ------------------------------- */

  const tab = await newTab({ width: 1440, height: 900, deviceScaleFactor: 2, mobile: true }, true)
  const td = tab.cdp
  await createNotebook(td, 'Fit Tablet')
  checkFilled(td, 'a tablet', await geom(td))
  await td.shot('73-fill-tablet')

  // rotate to portrait: the page must refit and take the width it now has
  await td.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1440, deviceScaleFactor: 2, mobile: true })
  await sleep(900)
  const portrait = await geom(td)
  checkFilled(td, 'rotated to portrait', portrait)
  check('rotated to portrait: the page took the new width', portrait.page.w >= portrait.winW - 1, `${Math.round(portrait.page.w)} of ${portrait.winW}`)
  await td.shot('74-fill-tablet-portrait')

  // ...and back
  await td.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: true })
  await sleep(900)
  checkFilled(td, 'rotated back to landscape', await geom(td))

  // a manual zoom is the reader's: rotation must not take it away
  await td.clickText('Zoom in')
  await sleep(400)
  const zoomBefore = (await geom(td)).zoom
  await td.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1440, deviceScaleFactor: 2, mobile: true })
  await sleep(900)
  const zoomRotated = (await geom(td)).zoom
  check('a manual zoom survives rotation', zoomRotated === zoomBefore, `"${zoomBefore}" → "${zoomRotated}"`)
  await td.clickText('Fit to screen')
  await sleep(500)
  checkFitted(td, 'Fit to screen after rotation', await geom(td))

  // the soft keyboard (and any resize while renaming) must not rescale the page; leaving the
  // field brings the fit back for the size the screen has now
  await td.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: true })
  await sleep(900)
  const zoomSkb0 = (await geom(td)).zoom
  await td.eval(`(() => { document.querySelector('input.title-input').focus(); return true })()`)
  await sleep(200)
  await td.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 560, deviceScaleFactor: 2, mobile: true })
  await sleep(900)
  const zoomSkb1 = (await geom(td)).zoom
  check('a resize while the title is focused does not rescale the page', zoomSkb1 === zoomSkb0, `"${zoomSkb0}" → "${zoomSkb1}"`)
  await td.eval(`(() => { document.activeElement.blur(); return true })()`)
  await sleep(900)
  const afterBlur = await geom(td)
  check('leaving the field refits the page for the new screen', afterBlur.zoom !== zoomSkb0 && clear(afterBlur) && fills(afterBlur), `"${zoomSkb0}" → "${afterBlur.zoom}"`)

  /* --------------------------- the fixtures leave ------------------------ */

  await td.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  await td.clickText('Back to library')
  await sleep(1200)
  await td.eval('window.confirm = () => true')
  for (const name of ['Fit Check', 'Fit Tablet', importedTitle]) {
    if (!name) continue
    const card = `[...document.querySelectorAll('.nb-card')].find((c) => c.textContent.includes(${JSON.stringify(name)}))`
    for (let k = 0; k < 5 && (await td.eval(`!!${card}`)); k++) {
      const menuBtn = await td.box(`${card}?.querySelector('.nb-menu-wrap button')`)
      if (!menuBtn) break
      await td.click(menuBtn.x, menuBtn.y)
      await sleep(300)
      const del = await td.box(`[...document.querySelectorAll('.menu-item')].find((b) => /Delete/.test(b.textContent))`)
      if (!del) break
      await td.click(del.x, del.y)
      await sleep(1200)
    }
    check(`the "${name}" fixture is deleted again`, !(await td.eval(`!!${card}`)))
  }

  const unexpected = [...cdp.errors, ...td.errors]
  check('no runtime errors', unexpected.length === 0, unexpected.slice(0, 3).join(' || '))
  await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
  await fetch(`http://127.0.0.1:${PORT}/json/close/${tab.t.id}`).catch(() => {})
} catch (e) {
  check('the suite ran to the end', false, String((e && e.message) || e))
}

console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
process.exit(results.every(Boolean) ? 0 : 1)
