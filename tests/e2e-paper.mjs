// Page setup e2e: paper is chosen when a notebook is created (size, portrait/landscape,
// colour, template) and can be changed while it is being used, from the toolbar's Page setup
// popover. The chosen paper drives the live canvas (and so the thumbnails and both exports),
// survives a reload, and "Apply to all pages" moves the whole notebook over at once. A PDF's
// pages keep the document's own geometry; blank pages inside such a notebook can still take
// any paper. The same controls are exercised on a touch tablet.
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

/** The live page: its CSS size and the paper colour under the ink (top-left corner). */
const PAGE = `(() => {
  const pv = document.querySelector('.page-view')
  const bg = document.querySelector('canvas[data-layer="bg"]')
  if (!pv || !bg) return 'null'
  const cs = getComputedStyle(pv)
  const px = bg.getContext('2d').getImageData(12, 12, 1, 1).data
  return JSON.stringify({ w: parseFloat(cs.width), h: parseFloat(cs.height), color: [px[0], px[1], px[2]] })
})()`
const pageInfo = async (cdp) => JSON.parse(await cdp.eval(PAGE))
/** Whether the template's line colour shows across the page point (x,y). The canvas
 *  oversampling blurs a one-pixel line, so a short run of device pixels is scanned and the
 *  mark counts as painted when some pixel sits clearly nearer the line than the paper. */
async function markAt(cdp, x, y, lineRgb, paperRgb) {
  const strip = JSON.parse(await cdp.eval(`(() => {
    const bg = document.querySelector('canvas[data-layer="bg"]')
    const pv = document.querySelector('.page-view')
    const rs = bg.width / parseFloat(getComputedStyle(pv).width)
    const g = bg.getContext('2d')
    const row = Math.floor(${y} * rs)
    const out = []
    for (let d = Math.floor((${x} - 1.5) * rs); d <= Math.ceil((${x} + 1.5) * rs); d++) {
      out.push([...g.getImageData(d, row, 1, 1).data].slice(0, 3))
    }
    return JSON.stringify(out)
  })()`))
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
  const toLine = Math.min(...strip.map((p) => dist(p, lineRgb)))
  // the strip always holds paper too; the mark is there when some pixel is far closer to
  // the line colour than the paper colour is to it
  const sep = dist(lineRgb, paperRgb)
  return { ok: toLine < 40 && toLine <= sep * 0.6, line: Math.round(toLine), paper: Math.round(sep) }
}
const near = (a, b, tol = 6) => a.every((v, i) => Math.abs(v - b[i]) <= tol)
const dims = (p) => `${p.w}×${p.h}`

/** How much ink a template has laid across the whole background canvas: pixels clearly away
 *  from the paper colour, counted on a stride so reading an A4 page stays cheap. The lines are
 *  one unit wide and antialiased, so a faint difference counts — flat paper is exactly flat. */
const templateInk = async (cdp, paperRgb) => Number(await cdp.eval(`(() => {
  const bg = document.querySelector('canvas[data-layer="bg"]')
  if (!bg) return -1
  const d = bg.getContext('2d').getImageData(0, 0, bg.width, bg.height).data
  const [r, g, b] = ${JSON.stringify(paperRgb)}
  let n = 0
  for (let i = 0; i < d.length; i += 16) {
    if (d[i + 3] > 20 && Math.abs(d[i] - r) + Math.abs(d[i + 1] - g) + Math.abs(d[i + 2] - b) > 16) n++
  }
  return n
})()`))

/** How many of the weekly planner's seven day-name cells carry lettering. Letter (816 x 1344)
 *  is the page in hand when this is asked; the band and the columns come from the template. */
const namedCells = async (cdp, paperRgb) => Number(await cdp.eval(`(() => {
  const bg = document.querySelector('canvas[data-layer="bg"]')
  const pv = document.querySelector('.page-view')
  if (!bg || !pv) return -1
  const rs = bg.width / parseFloat(getComputedStyle(pv).width)
  const m = 32
  const band = Math.round(m * 3.2)
  const colW = (816 - 2 * m) / 7
  const g = bg.getContext('2d')
  const [r, gg, b] = ${JSON.stringify(paperRgb)}
  let cells = 0
  for (let i = 0; i < 7; i++) {
    const x = Math.round((m + i * colW + 6) * rs)
    const y = Math.round((m + band * 0.15) * rs)
    const w = Math.max(1, Math.round((colW - 14) * rs))
    const h = Math.max(1, Math.round(band * 0.7 * rs))
    const d = g.getImageData(x, y, w, h).data
    let n = 0
    for (let k = 0; k < d.length; k += 4) {
      if (d[k + 3] > 20 && Math.abs(d[k] - r) + Math.abs(d[k + 1] - gg) + Math.abs(d[k + 2] - b) > 30) n++
    }
    if (n > 20) cells++
  }
  return cells
})()`))

/** The fit geometry: the page against the stage and the floating bottom chrome. */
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
    page: { left: p.left, right: p.right, top: p.top, bottom: p.bottom, w: p.width, h: p.height },
    gapLeft: p.left, gapRight: innerWidth - p.right, gapTop: p.top - s.top, gapBottom: chromeTop - p.bottom,
  })
})()`
const geom = async (cdp) => JSON.parse(await cdp.eval(GEOM))
const clear = (g) => g.gapLeft >= -0.5 && g.gapRight >= -0.5 && g.gapTop >= -0.5 && g.gapBottom >= -0.5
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

/** Create a notebook through the modal, choosing its paper like a reader would. */
async function createNotebook(cdp, title, opts = {}) {
  await cdp.clickText('New Notebook')
  await sleep(500)
  await cdp.eval(`(() => {
    const i = document.querySelector('.modal input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(i, ${JSON.stringify(title)})
    i.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(150)
  if (opts.size) await cdp.clickText(opts.size)
  if (opts.orientation) await cdp.clickText(opts.orientation)
  if (opts.color) await cdp.clickText(opts.color)
  if (opts.template) await cdp.clickText(opts.template)
  await sleep(200)
  await cdp.clickText('Create notebook')
  await sleep(2600)
}

/** The Page setup popover: always starts with "Apply to all pages" off. */
async function openSetup(cdp) {
  await cdp.clickText('Page setup')
  await sleep(300)
}

/** The paper colour of the page on screen, as painted onto the background canvas. */
const clickCheckbox = async (cdp, sel) => {
  const b = await cdp.box(`document.querySelector(${JSON.stringify(sel)})`)
  if (!b) throw new Error('checkbox not found: ' + sel)
  await cdp.click(b.x, b.y)
}

try {
  /* ------------------------------- desktop ------------------------------- */

  const { cdp, t } = await newTab({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  check('library renders', await cdp.eval('!!document.querySelector(".library")'))

  await cdp.clickText('New Notebook')
  await sleep(500)
  const presetCount = await cdp.eval('document.querySelectorAll(".modal .paper-chip").length')
  check('the new-notebook dialog offers the preset papers', presetCount >= 10, `${presetCount} chips (8 sizes + 2 orientations)`)
  const swatchCount = await cdp.eval('document.querySelectorAll(".modal .swatch").length')
  check('the new-notebook dialog offers paper colours', swatchCount >= 10, `${swatchCount} swatches`)
  await cdp.clickText('Cancel')
  await sleep(300)

  await createNotebook(cdp, 'Paper Check', { size: 'A5', orientation: 'Landscape', color: 'Rose', template: 'Grid' })
  check('editor opens for the new notebook', await cdp.eval('!!document.querySelector(".page-view")'))
  // The app opens the page filled to the screen; the layout checks below want the whole page,
  // so take it first (Fit to screen).
  await cdp.clickText('Fit to screen')
  await sleep(600)

  const created = await pageInfo(cdp)
  check('A5 landscape is on screen', created.w === 794 && created.h === 559, dims(created))
  check('the chosen paper colour is painted', near(created.color, [251, 238, 240]), `rgb(${created.color})`)
  const gridMark = await markAt(cdp, 32, 100, [227, 230, 239], [251, 238, 240])
  check('the chosen template is painted', gridMark.ok, `mark d${gridMark.line}, colours d${gridMark.paper} apart`)
  let g = await geom(cdp)
  check('a fitted page keeps filling the screen', clear(g) && fills(g), `t${g.gapTop.toFixed(0)} b${g.gapBottom.toFixed(0)}`)
  await cdp.shot('80-paper-created')

  await openSetup(cdp)
  check('the Page setup popover opens', await cdp.eval('!!document.querySelector(".paper-popover")'))
  check('it shows which paper the page is on', await cdp.eval('!![...document.querySelectorAll(".paper-popover .paper-chip")].find((b) => /^A5$/.test(b.textContent.trim()) && b.classList.contains("active"))'))
  await cdp.shot('81-paper-popover')

  // size: Legal, still landscape
  await cdp.clickText('Legal')
  await sleep(600)
  let p = await pageInfo(cdp)
  check('switching to Legal landscape resizes the page', p.w === 1344 && p.h === 816, dims(p))
  g = await geom(cdp)
  check('the resized page is refitted to the screen', clear(g) && fills(g), `t${g.gapTop.toFixed(0)} b${g.gapBottom.toFixed(0)}`)

  // orientation: portrait, same size
  await cdp.clickText('Portrait')
  await sleep(600)
  p = await pageInfo(cdp)
  check('flipping to portrait swaps the page shape', p.w === 816 && p.h === 1344, dims(p))

  // colour and template
  await cdp.clickText('Sky')
  await sleep(500)
  p = await pageInfo(cdp)
  check('another paper colour lands on the page', near(p.color, [232, 240, 251]), `rgb(${p.color})`)
  await cdp.clickText('Lined')
  await sleep(500)
  const lineMark = await markAt(cdp, 100, 64.5, [217, 221, 233], [232, 240, 251])
  check('another template paints its lines', lineMark.ok, `mark d${lineMark.line}, colours d${lineMark.paper} apart`)

  /* the papers a notebook can be set up with: the four the editor has always had, and the
     four it grew — each one has to put its own marks on the sheet */
  const chips = await cdp.eval(`[...document.querySelectorAll('.paper-popover .paper-chip')].map((b) => b.textContent.trim())`)
  check(
    'the new papers are on offer',
    ['Cornell', 'Staves', 'Weekly', 'Isometric'].every((t) => chips.includes(t)),
    chips.join(' '),
  )
  const line = [217, 221, 233]
  const sky = [232, 240, 251]

  await cdp.clickText('Cornell paper')
  await sleep(500)
  const cornellMark = await markAt(cdp, 100, 115.5, line, sky)
  check('Cornell paper rules its header and cue column', cornellMark.ok, `mark d${cornellMark.line}`)

  await cdp.clickText('Staves paper')
  await sleep(500)
  const stavesMark = await markAt(cdp, 100, 64.5, line, sky)
  check('music paper rules its first staff', stavesMark.ok, `mark d${stavesMark.line}`)

  await cdp.clickText('Weekly paper')
  await sleep(500)
  const weekMark = await markAt(cdp, 100, 102.5, line, sky)
  const days = await namedCells(cdp, sky)
  check('the weekly planner heads seven columns', weekMark.ok && days === 7, `mark d${weekMark.line}, ${days}/7 cells named`)

  await cdp.clickText('Isometric paper')
  await sleep(500)
  const isoInk = await templateInk(cdp, sky)
  check('isometric paper draws its 30° grid', isoInk > 400, `${isoInk} ink samples`)

  await cdp.clickText('Lined paper')
  await sleep(500)
  await cdp.clickText('Page setup')
  await sleep(300)

  /* persist across a reload */
  await sleep(1400)
  await cdp.send('Page.reload')
  await sleep(2800)
  check('the notebook reopens on reload', await cdp.eval('!!document.querySelector(".page-view")'))
  const reloaded = await pageInfo(cdp)
  check('the chosen paper survives a reload', reloaded.w === 816 && reloaded.h === 1344 && near(reloaded.color, [232, 240, 251]), `${dims(reloaded)} rgb(${reloaded.color})`)

  /* apply to every page, and page inheritance */
  await openSetup(cdp)
  await clickCheckbox(cdp, '.paper-popover input[type=checkbox]')
  await cdp.clickText('A6')
  await sleep(700)
  p = await pageInfo(cdp)
  check('apply-to-all moves the page to A6', p.w === 397 && p.h === 559, dims(p))
  await cdp.clickText('Page setup')
  await sleep(300)

  await cdp.clickText('Add page')
  await sleep(700)
  check('the added page opens', await cdp.eval('!!document.querySelector(".page-view")'))
  const added = await pageInfo(cdp)
  check('a new page inherits the paper of the one before it', added.w === 397 && added.h === 559 && near(added.color, [232, 240, 251]), `${dims(added)} rgb(${added.color})`)

  await openSetup(cdp)
  await clickCheckbox(cdp, '.paper-popover input[type=checkbox]')
  await cdp.clickText('Mint')
  await sleep(700)
  p = await pageInfo(cdp)
  check('apply-to-all colours the page on screen', near(p.color, [233, 244, 236]), `rgb(${p.color})`)
  await cdp.clickText('Page setup')
  await sleep(300)
  await cdp.clickText('Previous page')
  await sleep(700)
  const first = await pageInfo(cdp)
  check('the first page followed the apply-to-all too', first.w === 397 && first.h === 559 && near(first.color, [233, 244, 236]), `${dims(first)} rgb(${first.color})`)

  /* ------------------------------- the PDF ------------------------------ */

  if (existsSync(PDF)) {
    await cdp.clickText('Back to library')
    await sleep(1200)
    const doc = await cdp.send('DOM.getDocument', { depth: -1 })
    const input = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' })
    await cdp.send('DOM.setFileInputFiles', { files: [PDF], nodeId: input.nodeId })
    await sleep(4200)
    check('the import opened its notebook', /^#\/nb\//.test(await cdp.eval('location.hash')))
    await cdp.clickText('Fit to screen')
    await sleep(600)
    importedTitle = await cdp.eval('document.querySelector("input.title-input")?.value || ""')
    const pdfBefore = await pageInfo(cdp)
    await openSetup(cdp)
    const hint = await cdp.eval('document.querySelector(".paper-popover .popover-hint")?.textContent || ""')
    const sizeChips = await cdp.eval('document.querySelectorAll(".paper-popover .paper-chip").length')
    check('a PDF page says it keeps the document size', /keeps the document/i.test(hint) && sizeChips === 0, `"${hint.trim().slice(0, 46)}…" chips ${sizeChips}`)
    await cdp.clickText('Cream')
    await sleep(600)
    const pdfAfter = await pageInfo(cdp)
    check('a PDF page does not resize when its colour is set', pdfAfter.w === pdfBefore.w && pdfAfter.h === pdfBefore.h, `${dims(pdfBefore)} → ${dims(pdfAfter)}`)
    await cdp.clickText('Page setup')
    await sleep(300)

    // a blank page in the same notebook can take paper; applying to all leaves the PDF alone
    await cdp.clickText('Add page')
    await sleep(700)
    await openSetup(cdp)
    await clickCheckbox(cdp, '.paper-popover input[type=checkbox]')
    await cdp.clickText('A5')
    await sleep(700)
    const blank = await pageInfo(cdp)
    check('a blank page in a PDF notebook takes the chosen paper', blank.w === 559 && blank.h === 794, dims(blank))
    await cdp.clickText('Page setup')
    await sleep(300)
    await cdp.clickText('Previous page')
    await sleep(700)
    const pdfBack = await pageInfo(cdp)
    check('the PDF page kept its own geometry', pdfBack.w === pdfBefore.w && pdfBack.h === pdfBefore.h, `${dims(pdfBack)}`)
    await cdp.shot('82-paper-pdf')
  } else {
    console.log('note: no PDF at ' + PDF + ' — skipping the import checks')
  }

  /* ------------------------------- tablet ------------------------------- */

  const tab = await newTab({ width: 1440, height: 900, deviceScaleFactor: 2, mobile: true }, true)
  const td = tab.cdp
  await createNotebook(td, 'Paper Tablet', { size: 'A4', orientation: 'Landscape' })
  // The app opens the page filled to the screen; the layout checks below want the whole page,
  // so take it first (Fit to screen).
  await td.clickText('Fit to screen')
  await sleep(600)
  let tp = await pageInfo(td)
  check('a tablet opens on A4 landscape', tp.w === 1123 && tp.h === 794, dims(tp))
  let tg = await geom(td)
  check('the tablet page fills the screen', clear(tg) && fills(tg), `t${tg.gapTop.toFixed(0)} b${tg.gapBottom.toFixed(0)}`)
  await openSetup(td)
  await td.clickText('A3')
  await sleep(900)
  tp = await pageInfo(td)
  check('the tablet takes an A3 page', tp.w === 1587 && tp.h === 1123, dims(tp))
  tg = await geom(td)
  check('the big page is refitted on the tablet', clear(tg) && fills(tg), `t${tg.gapTop.toFixed(0)} b${tg.gapBottom.toFixed(0)}`)
  await td.shot('83-paper-tablet')

  /* --------------------------- the fixtures leave ------------------------ */

  await td.clickText('Back to library')
  await sleep(1200)
  await td.eval('window.confirm = () => true')
  for (const name of ['Paper Check', 'Paper Tablet', importedTitle]) {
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
