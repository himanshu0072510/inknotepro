// Editor polish e2e: the conveniences a finished notebook needs.
//
//   - focus mode: `F` (or its button) puts the page alone on the screen — both toolbar rows and
//     the rail step aside while the page nav stays — the page still takes ink, and Esc (or the
//     floating button) brings the furniture back;
//   - print: the print-and-share menu paints the page (or every page of the notebook) into a
//     hidden frame and hands that to the browser's print dialog, one sheet per page, with the
//     notebook's title on the job;
//   - share: the same paints go to the device's share sheet, and where the device has none —
//     this headless Chrome — the file lands in Downloads with a word about it.
//
// The suite makes its own notebook and puts it back in the library when it is done.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const DL = process.env.DOWNLOAD_DIR || '/tmp/opencode/inknote-polish-downloads'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await mkdir(OUT, { recursive: true })
await rm(DL, { recursive: true, force: true })
await mkdir(DL, { recursive: true })

/* ---------------------------------- cdp ---------------------------------- */

class CDP {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    this.errors = []
    ws.onmessage = (m) => this._m(m.data)
  }
  static async open(u) {
    const ws = new WebSocket(u)
    await new Promise((res, rej) => {
      ws.onopen = res
      ws.onerror = rej
    })
    return new CDP(ws)
  }
  _m(d) {
    const m = JSON.parse(d)
    if (m.id && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)
      this.pending.delete(m.id)
      if (m.error) p.rej(new Error(JSON.stringify(m.error)))
      else p.res(m.result)
      return
    }
    if (m.method === 'Runtime.exceptionThrown')
      this.errors.push('exception: ' + (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error')
      this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  send(method, params = {}) {
    const id = ++this.seq
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(e) {
    const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result.value
  }
  async shot(n) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64'))
  }
  async pen(type, x, y, force = 0.6) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(250)
  }
  async box(expr) {
    return JSON.parse(
      await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`),
    )
  }
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('control not found: ' + expr)
    await this.click(b.x, b.y)
  }
  async clickText(re) {
    await this.clickExpr(`[...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
  }
  /** A key as the reader presses it — Escape needs its own code. */
  async key(k) {
    const code = k.length === 1 ? 'Key' + k.toUpperCase() : k
    const base = { key: k, code, windowsVirtualKeyCode: k.length === 1 ? k.toUpperCase().charCodeAt(0) : k === 'Escape' ? 27 : 0 }
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    await sleep(280)
  }
}

const results = []
const check = (label, ok, detail = '') => {
  results.push(!!ok)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
}

/* --------------------------------- probes --------------------------------- */

/** The editor's furniture: focus mode, what the toolbar rows are doing, the way back out, and
    how much of the screen the stage has. */
const FOCUS = `(() => {
  const nb = document.querySelector('.notebook')
  const top = document.querySelector('.toolbar-top')
  const bottom = document.querySelector('.toolbar-bottom')
  const exit = document.querySelector('.focus-exit')
  const stage = document.querySelector('.stage')
  const nav = document.querySelector('.page-nav')
  return JSON.stringify({
    focus: !!nb && /(^| )focus( |$)/.test(nb.className),
    top: top ? getComputedStyle(top).display : 'missing',
    bottom: bottom ? getComputedStyle(bottom).display : 'missing',
    exit: exit ? Math.round(exit.getBoundingClientRect().height) : 0,
    nav: nav ? Math.round(nav.getBoundingClientRect().height) : 0,
    stageH: stage ? Math.round(stage.getBoundingClientRect().height) : -1,
  })
})()`
const focusState = async () => JSON.parse(await cdp.eval(FOCUS))

/** The dark pixels committed to the page's ink layer. */
const INK = `(() => {
  const c = document.querySelector('.page-view canvas[data-layer="ink"]')
  if (!c) return -1
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let n = 0
  for (let i = 0; i < d.length; i += 16) if (d[i + 3] > 30) n++
  return n
})()`

/** The print frame the app has put on the page, and the sheets in it. */
const FRAME = `(() => {
  const f = document.querySelector('.print-frame')
  if (!f) return 'null'
  const doc = f.contentDocument
  const imgs = doc ? [...doc.querySelectorAll('img')] : []
  return JSON.stringify({
    imgs: imgs.length,
    loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
    title: doc ? doc.title : '',
  })
})()`
const frameState = async () => JSON.parse((await cdp.eval(FRAME)) ?? 'null')
const waitForFrame = async (sheets, ms = 8000) => {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < ms) {
    last = await frameState()
    if (last && last.imgs === sheets && last.loaded === sheets) return last
    await sleep(200)
  }
  return last
}

/** The print-and-share menu's rows, by the title each one carries. */
const MENU = `JSON.stringify([...document.querySelectorAll('.share-popover .reading-row')].map((b) => (b.getAttribute('title') || '').trim()))`

const TOAST = `document.querySelector('.toast')?.textContent || ''`

/** Wait for a download to land, and hand back its name, size and first bytes. */
async function waitForFile(dir, match, ms = 60000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const names = await readdir(dir).catch(() => [])
    const hit = names.find(match)
    if (hit && !names.some((n) => n.endsWith('.crdownload'))) {
      const buf = await readFile(`${dir}/${hit}`)
      await rm(`${dir}/${hit}`, { force: true })
      return { name: hit, bytes: buf.length, head: buf.subarray(0, 8).toString('latin1') }
    }
    await sleep(200)
  }
  return null
}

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

/* -------------------------------- harness -------------------------------- */

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('DOM.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL })
await sleep(1600)

/* ----------------------- 0. a notebook of two pages ----------------------- */

await cdp.clickText('New Notebook')
await sleep(600)
await cdp.eval(`(() => {
  const i = document.querySelector('.modal input')
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  set.call(i, 'Polish Notes')
  i.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(200)
await cdp.clickText('Create notebook')
for (let i = 0; i < 40 && !(await cdp.eval('!!document.querySelector(".page-view")')); i++) await sleep(200)
await sleep(900)
const nbId = await cdp.eval(`location.hash.replace('#/nb/', '')`)
check('the suite has a notebook of its own', !!nbId && /^nb_/.test(nbId), nbId)

// a second page, so printing the notebook has two sheets to lay out
await cdp.clickExpr(`document.querySelector('.nav-btn.add')`)
await sleep(900)
await cdp.clickText('Fit to screen')
await sleep(600)
const label = await cdp.eval(`document.querySelector('.page-label')?.textContent?.trim() || ''`)
check('the notebook has two pages', label.startsWith('2 / 2'), `"${label}"`)

/* --------------------------------- 1. focus -------------------------------- */

const open = await focusState()
check('the tools are there to begin with', !open.focus && open.top !== 'none' && open.bottom !== 'none' && open.exit === 0, `${open.top}/${open.bottom}, stage ${open.stageH}px`)

await cdp.clickExpr(`document.querySelector('button[title^="Focus mode"]')`)
await sleep(500)
const focused = await focusState()
check(
  'focus mode takes the furniture off the screen',
  focused.focus && focused.top === 'none' && focused.bottom === 'none',
  `focus ${focused.focus}, rows ${focused.top}/${focused.bottom}`,
)
check('...the page gets the room back', focused.stageH > open.stageH + 40, `stage ${open.stageH} → ${focused.stageH}px`)
check('...the page nav stays in reach, and one button leads back out', focused.nav > 0 && focused.exit > 0, `nav ${focused.nav}px, exit ${focused.exit}px`)

// the page still takes ink: focus mode is about the furniture, not the pen
const pv = await cdp.box(`document.querySelector('.page-view')`)
await cdp.pen('mousePressed', pv.x - 120, pv.y - 60, 0.7)
for (let i = 1; i <= 10; i++) {
  await cdp.pen('mouseMoved', pv.x - 120 + i * 20, pv.y - 60 + Math.sin(i / 2) * 14, 0.7)
  await sleep(8)
}
await cdp.pen('mouseReleased', pv.x + 80, pv.y - 60, 0)
await sleep(900)
const ink = await cdp.eval(INK)
check('the pen still writes in focus mode', ink > 30, `${ink} dark pixels on the ink layer`)
await cdp.shot('93-focus-written')

await cdp.key('Escape')
const escaped = await focusState()
check('Esc brings the tools back', !escaped.focus && escaped.top !== 'none' && escaped.exit === 0, `focus ${escaped.focus}, top ${escaped.top}`)

await cdp.key('f')
const keyed = await focusState()
check('`F` toggles it from the keyboard', keyed.focus && keyed.top === 'none', `focus ${keyed.focus}`)
await cdp.clickExpr(`document.querySelector('.focus-exit')`)
const back = await focusState()
check('...and the on-screen button leaves again', !back.focus && back.top !== 'none' && back.exit === 0, `focus ${back.focus}, top ${back.top}`)

/* --------------------------------- 2. print -------------------------------- */

await cdp.clickExpr(`document.querySelector('button[title="Print & share"]')`)
await sleep(350)
const menu = JSON.parse(await cdp.eval(MENU))
check(
  'the menu offers both formats, to print and to share',
  menu.join('|') === 'Print this page|Print the notebook|Share this page (PNG)|Share the notebook (PDF)',
  menu.join(' | ') || '(no rows)',
)

await cdp.clickText('Print this page')
await sleep(500)
const toastPrint = await cdp.eval(TOAST)
const one = await waitForFrame(1)
check('printing the page paints it into a hidden frame', !!one && one.imgs === 1 && one.loaded === 1, one ? `${one.imgs} sheet, ${one.loaded} loaded` : 'no frame')
check('...and says what it is doing', /print/i.test(toastPrint), toastPrint)
check('...with the notebook title on the job', !!one && one.title === 'Polish Notes', one ? `"${one.title}"` : '')
await cdp.shot('94-print-page')

await cdp.eval(`document.querySelector('.print-frame')?.remove()`)
await cdp.clickExpr(`document.querySelector('button[title="Print & share"]')`)
await sleep(350)
await cdp.clickText('Print the notebook')
const two = await waitForFrame(2, 12000)
check('printing the notebook lays out every page', !!two && two.imgs === 2 && two.loaded === 2, two ? `${two.imgs} sheets, ${two.loaded} loaded` : 'no frame')

/* --------------------------------- 3. share -------------------------------- */

const hasShare = await cdp.eval(`typeof navigator.share === 'function' && typeof navigator.canShare === 'function'`)
if (hasShare) {
  check('this device has a share sheet: the fallback is not exercised here', true, 'navigator.share present')
} else {
  // the app has to notice there is nowhere to share to, and put the file in Downloads instead
  await cdp.eval(`document.querySelector('.print-frame')?.remove()`)
  await cdp.clickExpr(`document.querySelector('button[title="Print & share"]')`)
  await sleep(350)
  await cdp.clickText('Share this page \\(PNG\\)')
  await sleep(400)
  const toastShare = await cdp.eval(TOAST)
  const shown = Number((await cdp.eval(`document.querySelector('.page-label')?.textContent || ''`)).split('/')[0].trim())
  const png = await waitForFile(DL, (n) => n.endsWith('.png'))
  check(
    'sharing the page falls back to a download',
    !!png && png.name === `Polish Notes-p${shown}.png` && png.bytes > 2000,
    png ? `${png.name}, ${png.bytes} bytes` : 'no file',
  )
  check('...and the file is a real PNG', !!png && png.head.startsWith('\x89PNG'), png ? JSON.stringify(png.head) : '')
  check('...with a word about why', /not available here/.test(toastShare) && /saved instead/.test(toastShare), toastShare)

  await cdp.clickExpr(`document.querySelector('button[title="Print & share"]')`)
  await sleep(350)
  await cdp.clickText('Share the notebook \\(PDF\\)')
  const pdf = await waitForFile(DL, (n) => n.endsWith('.pdf'), 90000)
  check('sharing the notebook falls back to a download too', !!pdf && pdf.name === 'Polish Notes.pdf' && pdf.bytes > 2000, pdf ? `${pdf.name}, ${pdf.bytes} bytes` : 'no file')
  check('...and the file is a real PDF', !!pdf && pdf.head.startsWith('%PDF-'), pdf ? JSON.stringify(pdf.head) : '')
}

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))

/* ------------------------------ 4. cleaning up ----------------------------- */

await cdp.eval(`document.querySelectorAll('.print-frame').forEach((f) => f.remove())`)
await cdp.eval(CLEANUP([nbId])).catch(() => {})
await sleep(400)
const left = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  return nbs.some((n) => n.id === ${JSON.stringify(nbId)})
})()`)
check('the notebook the run made is gone again', left === false)

const good = results.filter(Boolean).length
console.log(`\nsummary: ${good}/${results.length} passed`)
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(good === results.length ? 0 : 1)
