// Reading extras e2e: night mode, a two-page spread, a left-handed layout, and the PDF's own text.
//
// A reader spends more time with a document than a writer does with a pen, so this suite checks
// the reading side of InkNote:
//   * the Text tool lays the PDF's text over the page image, positioned where the words are
//     printed, selectable by drag and copyable with the browser's own Ctrl+C — and it draws no ink
//   * night mode inverts the page (dark paper, light ink) and survives a reload
//   * a two-page spread shows the pair (1,2) (3,4), marks both halves in the rail, lands ink on
//     the page it was drawn on, and turns by two
//   * left-handed mode mirrors the chrome: the rail moves to the left and the toolbar rows flip
//
// It leaves the reading settings at their defaults (the rest of the suites share this profile)
// and deletes the notebooks it made.
import { writeFile } from 'node:fs/promises'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const PDF = process.env.PDF || '/tmp/opencode/multipage.pdf'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------------------------- CDP ---------------------------------- */

class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); this.errors = []; ws.onmessage = (m) => this._m(m.data) }
  static async open(u) { const ws = new WebSocket(u); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej }); return new CDP(ws) }
  _m(d) {
    const m = JSON.parse(d)
    if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); return }
    if (m.method === 'Page.javascriptDialogOpening') void this.send('Page.handleJavaScriptDialog', { accept: true })
    if (m.method === 'Runtime.exceptionThrown') this.errors.push('exception: ' + (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async mouse(type, x, y) { await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }) }
  async pen(type, x, y, force = 0.6) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  /** a real drag: the browser's own selection logic only runs for trusted events */
  async drag(x0, y0, x1, y1, steps = 12) {
    await this.mouse('mousePressed', x0, y0)
    for (let i = 1; i <= steps; i++) {
      await this.mouse('mouseMoved', x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps)
      await sleep(8)
    }
    await this.mouse('mouseReleased', x1, y1)
    await sleep(120)
  }
  async key(k, code, vk) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, text: k })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk })
    await sleep(200)
  }
  async box(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }) })()`)) }
  async clickExpr(expr) {
    const b = await this.box(expr)
    if (!b) throw new Error('control not found: ' + expr)
    await this.mouse('mousePressed', b.x, b.y)
    await this.mouse('mouseReleased', b.x, b.y)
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
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const LABEL = `document.querySelector('.page-label')?.textContent?.trim() || ''`
const VIEWS = `document.querySelectorAll('.page-view').length`

/** Page-unit coordinates -> the pixels of a layer that carry something: opaque, and not
 *  paper-white. (The sample PDF prints its words in blue rather than black, so a "dark
 *  pixels" test would call its text background.) */
const MARKED_IN = (x0, y0, x1, y1, layer = 'bg') => `(() => {
  const v = document.querySelector('.page-view')
  const c = v && v.querySelector('canvas[data-layer="${layer}"]')
  if (!c) return -1
  const k = c.width / v.offsetWidth
  const x = Math.max(0, Math.round(${x0} * k)), y = Math.max(0, Math.round(${y0} * k))
  const w = Math.min(c.width - x, Math.round((${x1} - ${x0}) * k)), h = Math.min(c.height - y, Math.round((${y1} - ${y0}) * k))
  if (w <= 0 || h <= 0) return -1
  const d = c.getContext('2d').getImageData(x, y, w, h).data
  let marked = 0
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] > 40 && (d[i] < 220 || d[i + 1] < 220 || d[i + 2] < 220)) marked++
  }
  return marked
})()`

/** the first text span of the page, in the page's own coordinates */
const SPAN_BOX = `(() => {
  const v = document.querySelector('.page-view')
  const s = document.querySelector('.pdf-text-layer span')
  if (!v || !s) return 'null'
  const vr = v.getBoundingClientRect(), sr = s.getBoundingClientRect()
  const k = vr.width / v.offsetWidth
  return JSON.stringify({
    x0: (sr.left - vr.left) / k, y0: (sr.top - vr.top) / k,
    x1: (sr.right - vr.left) / k, y1: (sr.bottom - vr.top) / k,
    text: s.textContent, spans: document.querySelectorAll('.pdf-text-layer span').length,
    pointer: getComputedStyle(document.querySelector('.pdf-text-layer')).pointerEvents,
    canvasPointer: getComputedStyle(v.querySelector('canvas[data-layer="ink"]')).pointerEvents,
  })
})()`

/** the library, seen from outside: notebooks, and strokes per page */
const LIBS = `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = (store) => new Promise((res) => { const r = db.transaction(store, 'readonly').objectStore(store).getAll(); r.onsuccess = () => res(r.result) })
  const nbs = await all('notebooks')
  const pages = await all('pages')
  return JSON.stringify({
    notebooks: nbs.map((n) => ({ id: n.id, title: n.title, pages: (n.pageIds || []).length, pdf: !!n.pdfFileId })),
    ink: pages.filter((p) => (p.strokes || []).length).map((p) => ({ nb: p.notebookId, pdfPage: p.pdfPageIndex ?? null, strokes: p.strokes.length })),
  })
})()`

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

/** reading settings, written straight to localStorage so a crashed run cannot poison the profile */
const SET_READING = (o) => `(async () => {
  localStorage.setItem('inknote.reading', JSON.stringify(${JSON.stringify(o)}))
  return localStorage.getItem('inknote.reading')
})()`
const READ_READING = `JSON.parse(localStorage.getItem('inknote.reading') || 'null')`
const READING_DEFAULT = { night: false, auto: false, spread: false, hand: 'right' }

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
await sleep(1600)

/** the reading popover: opened on demand, since a click on the page closes it */
const readingOpen = async () => {
  if (!(await cdp.eval(`!!document.querySelector('.reading-row')`))) await cdp.clickExpr(`document.querySelector('button[title^="Reading"]')`)
  await sleep(250)
}

/** one switch of that popover — matched on the row itself, since the button that opens the
 *  popover carries all three names in its title */
const clickRow = async (text) => {
  await cdp.clickExpr(`[...document.querySelectorAll('.reading-row')].find((b) => new RegExp(${JSON.stringify(text)}, 'i').test(b.textContent))`)
  await sleep(400)
}

/** every notebook this suite makes, dropped again at the end */
const mine = []
let importedId = null

try {
  // start from the default layout whatever the last run left behind
  await cdp.eval(SET_READING(READING_DEFAULT))
  await cdp.eval(`location.hash = '#/'`)
  await cdp.eval(`location.reload()`)
  await waitFor(cdp, `!!document.querySelector('.library')`, 30000, 'the library to boot')
  const baseline = JSON.parse(await cdp.eval(LIBS))
  const baseIds = new Set(baseline.notebooks.map((n) => n.id))

  /* ------------------- 0. a plain notebook has no text to read ------------ */

  await cdp.clickText('New Notebook')
  await waitFor(cdp, `!!document.querySelector('.modal input')`, 8000, 'the new-notebook dialog')
  await cdp.eval(`(() => {
    const i = document.querySelector('.modal input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(i, 'Reading fixtures')
    i.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await cdp.clickText('Create notebook')
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 20000, 'the fresh notebook to open')
  // The app opens the page filled to the screen; these checks work in page coordinates, so
  // take the whole page first (Fit to screen).
  await cdp.clickText('Fit to screen')
  await sleep(700)
  await sleep(700)
  const textButton = await cdp.eval(`!![...document.querySelectorAll('.tool-btn')].find((b) => /Text \\(T\\)/.test(b.getAttribute('title') || ''))`)
  const theReadingButton = await cdp.eval(`!!document.querySelector('button[title^="Reading"]')`)
  // The Text tool is always offered now: with no PDF it types, with one it also selects the
  // document's own text. What a plain notebook must not do is put a text layer on the page.
  const emptyLayer = await cdp.eval(`document.querySelector('.pdf-text-layer')?.childElementCount ?? -1`)
  check('a notebook with no PDF still offers the Text tool, for typing', textButton)
  check('but lays down no PDF text layer', emptyLayer === 0, String(emptyLayer))
  check('and the reading controls are there all the same', theReadingButton)
  const plain = (JSON.parse(await cdp.eval(LIBS)).notebooks.find((n) => !baseIds.has(n.id)) || {}).id
  if (plain) mine.push(plain)

  /* -------------------- 1. the PDF's text, made selectable ---------------- */

  await cdp.clickExpr(`document.querySelector('button[title="Back to library"]')`)
  await waitFor(cdp, `!!document.querySelector('.library')`, 20000, 'the library again')
  await cdp.setFile('input[accept*="pdf"]', PDF)
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 40000, 'the imported notebook to open')
  // The app opens the page filled to the screen; these checks work in page coordinates, so
  // take the whole page first (Fit to screen).
  await cdp.clickText('Fit to screen')
  await sleep(700)
  await sleep(1000)
  const importedLabel = await cdp.eval(LABEL)
  check('the sample PDF is open', /^1 \//.test(importedLabel), `"${importedLabel}"`)
  const imported = JSON.parse(await cdp.eval(LIBS)).notebooks.find((n) => !baseIds.has(n.id) && n.pdf)
  if (imported) { importedId = imported.id; mine.push(imported.id) }
  const textToolOffered = await cdp.eval(`!![...document.querySelectorAll('.tool-btn')].find((b) => /Text \\(T\\)/.test(b.getAttribute('title') || ''))`)
  check('the Text tool appears once there is text to read', textToolOffered)

  // T picks it up
  await cdp.key('t', 'KeyT', 84)
  await waitFor(cdp, `!!document.querySelector('.page-view.text-active')`, 8000, 'the Text tool to activate')
  const span = JSON.parse(await waitFor(cdp, SPAN_BOX, 20000, 'the text layer to fill'))
  const activeTool = await cdp.eval(`document.querySelector('.tool-btn.active')?.getAttribute('title') || ''`)
  check('T hands the page to the text layer', /Text/.test(activeTool), activeTool)
  check('the layer holds the PDF words', span.text.trim() === 'Page 1' && span.spans === 1, `"${span.text}" (${span.spans} span)`)

  // the span has to sit on the printed words, not near them
  // the page image paints asynchronously, so wait for the words to arrive before comparing
  await waitFor(cdp, `(${MARKED_IN(span.x0, span.y0, span.x1, span.y1)}) > 20`, 25000, 'the page image to paint').catch(() => {})
  const onText = await cdp.eval(MARKED_IN(span.x0, span.y0, span.x1, span.y1))
  const aboveText = await cdp.eval(MARKED_IN(span.x0, Math.max(0, span.y0 - 90), span.x1, Math.max(0, span.y0 - 8)))
  check('the layer sits on the printed words', onText > 20, `${onText} printed pixels inside the span`)
  check('and not somewhere near it', aboveText === 0, `${aboveText} printed pixels just above`)

  const vr = JSON.parse(await cdp.eval(`(() => { const v = document.querySelector('.page-view'); const r = v.getBoundingClientRect(); return JSON.stringify({ left: r.left, top: r.top, k: r.width / v.offsetWidth }) })()`))
  const sx = (v) => vr.left + v * vr.k
  const sy = (v) => vr.top + v * vr.k
  check(
    'the layer takes the pointer and the canvases let go',
    span.pointer === 'auto' && span.canvasPointer === 'none',
    `layer ${span.pointer}, ink canvas ${span.canvasPointer}`,
  )

  // a real drag selects the words, the way it would in any other reader
  await cdp.drag(sx(span.x0 - 6), sy((span.y0 + span.y1) / 2), sx(span.x1 + 6), sy((span.y0 + span.y1) / 2))
  const selected = await cdp.eval(`window.getSelection().toString()`)
  check('a drag selects the document text', /Page 1/.test(selected), `"${selected}"`)
  await cdp.shot('50-text-selected')

  // and Ctrl+C is the browser's to handle: the app must not swallow it
  const prevented = await cdp.eval(`(() => {
    const ev = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
    window.dispatchEvent(ev)
    return ev.defaultPrevented
  })()`)
  check('Ctrl+C is left to the browser to copy the text', prevented === false)

  // the pen must not draw while the page is being read
  await cdp.pen('mousePressed', sx(200), sy(500), 0.7)
  for (let i = 1; i <= 12; i++) { await cdp.pen('mouseMoved', sx(200 + i * 12), sy(500), 0.7); await sleep(8) }
  await cdp.pen('mouseReleased', sx(340), sy(500), 0)
  await sleep(500)
  const noInk = await cdp.eval(MARKED_IN(180, 460, 380, 540, 'ink'))
  const inkAfterRead = JSON.parse(await cdp.eval(LIBS)).ink.filter((p) => p.nb === importedId)
  check('reading draws no ink', noInk === 0 && inkAfterRead.length === 0, `${noInk} dark pixels, ${inkAfterRead.length} inked pages`)

  // back to the pen: the layer goes away and the ink comes back
  await cdp.key('p', 'KeyP', 80)
  await sleep(400)
  const back = JSON.parse(await cdp.eval(`(() => { const l = document.querySelector('.pdf-text-layer'); return JSON.stringify({ active: !!document.querySelector('.page-view.text-active'), kids: l ? l.childElementCount : -1 }) })()`))
  check('back on the pen the layer holds nothing', !back.active && back.kids === 0, `active ${back.active}, ${back.kids} spans`)

  await cdp.pen('mousePressed', sx(150), sy(400), 0.7)
  for (let i = 1; i <= 14; i++) { await cdp.pen('mouseMoved', sx(150 + i * 14), sy(400 + Math.sin(i / 3) * 20), 0.7); await sleep(8) }
  await cdp.pen('mouseReleased', sx(346), sy(400), 0)
  await sleep(900)
  const penInk = await cdp.eval(MARKED_IN(140, 360, 360, 460, 'ink'))
  const written = JSON.parse(await cdp.eval(LIBS)).ink.filter((p) => p.nb === importedId)
  check('the pen writes again', penInk > 30 && written.length === 1, `${penInk} dark pixels, ${written.length} inked page`)

  /* ----------------------------- 2. night mode ---------------------------- */

  await readingOpen()
  const rowList = JSON.parse(await cdp.eval(`JSON.stringify([...document.querySelectorAll('.reading-row')].map((b) => b.textContent.replace(/\\s+/g, ' ').trim()))`))
  check(
    'the reading popover holds the switches, the system link included',
    rowList.length === 4 &&
      /Night mode/.test(rowList[0]) &&
      /Follow the system/.test(rowList[1]) &&
      /Two-page spread/.test(rowList[2]) &&
      /Left-handed/.test(rowList[3]),
    rowList.map((r) => r.split(' ').slice(0, 2).join(' ')).join(' | '),
  )

  await clickRow('Night mode')
  await sleep(400)
  const nightState = JSON.parse(await cdp.eval(`(() => {
    const el = document.querySelector('.page-transform')
    return JSON.stringify({ cls: el.className, filter: getComputedStyle(el).filter, stored: (${READ_READING} || {}).night ?? null })
  })()`))
  check(
    'night mode inverts the page and only the page',
    /(^| )night( |$)/.test(nightState.cls) && /invert\(1\)/.test(nightState.filter),
    `${nightState.cls} -> ${nightState.filter}`,
  )
  check('the choice is remembered', nightState.stored === true)
  await cdp.shot('51-night')

  // a reload has to bring it back
  await cdp.eval(`location.hash = '#/'`)
  await cdp.eval(`location.reload()`)
  await waitFor(cdp, `!!document.querySelector('.library')`, 30000, 'the library after the reload')
  await cdp.eval(`location.hash = '#/nb/' + encodeURIComponent(${JSON.stringify(importedId)})`)
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 30000, 'the notebook to reopen')
  // The app opens the page filled to the screen; these checks work in page coordinates, so
  // take the whole page first (Fit to screen).
  await cdp.clickText('Fit to screen')
  await sleep(700)
  await sleep(700)
  const persisted = await cdp.eval(`document.querySelector('.page-transform').className`)
  check('it is still night after a reload', /night/.test(persisted), persisted)

  await readingOpen()
  await clickRow('Night mode')
  await sleep(400)
  const dayAgain = await cdp.eval(`document.querySelector('.page-transform').className`)
  check('and it switches back to paper', !/night/.test(dayAgain), dayAgain || '(no class)')

  /* -------------------------- 3. two-page spread -------------------------- */

  await readingOpen()
  await clickRow('Two-page spread')
  await sleep(900)
  const spreadLabel = await cdp.eval(LABEL)
  const two = await cdp.eval(VIEWS)
  check('the spread shows two pages', two === 2, `${two} pages on screen`)
  check('and the label names the pair', spreadLabel === '1–2 / 6', `"${spreadLabel}"`)

  const geom = JSON.parse(await cdp.eval(`(() => {
    const [a, b] = [...document.querySelectorAll('.page-view')]
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect()
    return JSON.stringify({ gap: Math.round(rb.left - ra.right), sameTop: Math.abs(ra.top - rb.top) < 2, sameW: Math.abs(ra.width - rb.width) < 2 })
  })()`))
  check('the halves are side by side under one transform', geom.gap > 8 && geom.sameTop && geom.sameW, `gap ${geom.gap}px`)

  await cdp.clickExpr(`document.querySelector('button[title="Page manager"]')`)
  await sleep(700)
  const marked = await cdp.eval(`document.querySelectorAll('.thumb.active').length`)
  check('the rail marks both halves of the spread', marked === 2, `${marked} thumbnails marked`)
  await cdp.clickExpr(`document.querySelector('button[title="Page manager"]')`)
  await sleep(400)

  // ink on the right half belongs to the second page
  const rightBox = JSON.parse(await cdp.eval(`(() => { const r = document.querySelectorAll('.page-view')[1].getBoundingClientRect(); return JSON.stringify({ left: r.left, top: r.top, w: r.width, h: r.height }) })()`))
  const rx = rightBox.left + rightBox.w * 0.3
  const ry = rightBox.top + rightBox.h * 0.55
  await cdp.pen('mousePressed', rx, ry, 0.7)
  for (let i = 1; i <= 14; i++) { await cdp.pen('mouseMoved', rx + i * 12, ry + Math.sin(i / 3) * 14, 0.7); await sleep(8) }
  await cdp.pen('mouseReleased', rx + 168, ry, 0)
  await sleep(1000)
  const spreadInk = JSON.parse(await cdp.eval(LIBS)).ink.filter((p) => p.nb === importedId)
  const onFirst = spreadInk.find((p) => p.pdfPage === 0)
  const onSecond = spreadInk.find((p) => p.pdfPage === 1)
  check(
    'ink drawn on the right half lands on the second page',
    !!onSecond && onSecond.strokes === 1 && !!onFirst && onFirst.strokes === 1,
    `page 1: ${onFirst?.strokes ?? 0} stroke, page 2: ${onSecond?.strokes ?? 0}`,
  )
  await cdp.shot('52-spread-with-ink')

  await cdp.clickExpr(`document.querySelector('.page-nav .nav-btn[title^="Next"]')`)
  await sleep(900)
  const turned = await cdp.eval(LABEL)
  check('a turn in spread mode moves a whole spread', turned === '3–4 / 6', `"${turned}"`)

  await readingOpen()
  await clickRow('Two-page spread')
  await sleep(900)
  const single = await cdp.eval(VIEWS)
  const singleLabel = await cdp.eval(LABEL)
  check('closing the spread gives the page back', single === 1 && singleLabel === '3 / 6', `${single} page, "${singleLabel}"`)

  /* --------------------------- 4. left-handed too ------------------------- */

  await readingOpen()
  await clickRow('Left-handed')
  await sleep(500)
  const handed = JSON.parse(await cdp.eval(`(() => {
    const bar = document.querySelector('.toolbar-top')
    return JSON.stringify({ root: document.querySelector('.notebook').className, dir: getComputedStyle(bar).flexDirection, stored: (${READ_READING} || {}).hand ?? null })
  })()`))
  check(
    'left-handed mode mirrors the chrome',
    /hand-left/.test(handed.root) && handed.dir === 'row-reverse',
    `${handed.root} / toolbar ${handed.dir}`,
  )
  check('the choice is remembered too', handed.stored === 'left')

  await cdp.clickExpr(`document.querySelector('button[title="Page manager"]')`)
  await sleep(700)
  const railLeft = await cdp.eval(`(() => { const r = document.querySelector('.thumbs-panel').getBoundingClientRect(); return Math.round(r.left) })()`)
  const half = await cdp.eval(`Math.round(window.innerWidth / 2)`)
  check('the rail moves to the side a left hand is not', railLeft < half, `rail at ${railLeft}, window middle ${half}`)
  await cdp.clickExpr(`document.querySelector('button[title="Page manager"]')`)
  await sleep(400)

  await readingOpen()
  await clickRow('Left-handed')
  await sleep(500)
  await cdp.clickExpr(`document.querySelector('button[title="Page manager"]')`)
  await sleep(700)
  const railRight = await cdp.eval(`(() => { const r = document.querySelector('.thumbs-panel').getBoundingClientRect(); return Math.round(r.left) })()`)
  check('and goes back to the right-hand side', railRight > half, `rail at ${railRight}`)
  await cdp.clickExpr(`document.querySelector('button[title="Page manager"]')`)
  await sleep(400)

  /* ----------------------- 5. the profile is left clean ------------------- */

  const stored = await cdp.eval(READ_READING)
  check(
    'the reader is left with the default layout',
    stored && stored.night === false && stored.spread === false && stored.hand === 'right',
    JSON.stringify(stored),
  )
  check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
} catch (e) {
  check('the suite ran to the end', false, String((e && e.message) || e))
} finally {
  // whatever happened: default settings, and the notebooks this run made are gone
  await cdp.eval(SET_READING(READING_DEFAULT)).catch(() => {})
  await cdp.eval(CLEANUP(mine)).catch(() => {})
  await sleep(300)
  const left = JSON.parse(await cdp.eval(LIBS).catch(() => '{"notebooks":[]}'))
  const extra = left.notebooks.filter((n) => mine.includes(n.id)).length
  check('the notebooks this suite made are gone again', extra === 0, `${extra} left behind`)
}

console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
