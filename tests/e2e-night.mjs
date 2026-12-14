// Auto night mode e2e: the page answering to the device it is read on.
//
//   - the Reading popover carries "Follow the system" beside Night mode, and while the link is
//     on the page follows the device's dark setting live — emulated here, a real change on a
//     real device — and only the page: the chrome around it stays in daylight colours;
//   - the link is what survives, not the moment it was saved: opening the app on a dark device
//     comes up in night mode and on a light one in daylight;
//   - choosing night by hand — the switch or `N` — is a manual choice: it drops the link (the
//     toast says so) and later changes of the device no longer move the page, while the look
//     the reader chose stays until they change it.
const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await (await import('node:fs/promises')).mkdir(OUT, { recursive: true })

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
    await (await import('node:fs/promises')).writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64'))
  }
  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(240)
  }
  async clickText(re) {
    const b = JSON.parse(
      await this.eval(
        `(() => { const el = [...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null); if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) })()`,
      ),
    )
    if (!b) throw new Error('control not found: ' + re)
    await this.click(b.x, b.y)
  }
  /** A key, the way the reader would press it. */
  async key(k) {
    const base = { key: k, code: 'Key' + k.toUpperCase(), windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) }
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    await sleep(260)
  }
}

const results = []
const check = (label, ok, detail = '') => {
  results.push(!!ok)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
}

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('DOM.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1400)

/* --------------------------------- probes --------------------------------- */

/** What the device is asking for. Light is fixed first so a dark laptop does not decide the run. */
const system = (value) => cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] })

/** The page as the reader sees it: the night class, the filter, and what the browser stored. */
const NIGHT = `(() => {
  const el = document.querySelector('.page-transform')
  const chrome = document.querySelector('.toolbar-top')
  const read = JSON.parse(localStorage.getItem('inknote.reading') || '{}')
  return JSON.stringify({
    cls: el ? el.className : '',
    filter: el ? getComputedStyle(el).filter : '',
    chrome: chrome ? getComputedStyle(chrome).filter : '',
    auto: read.auto ?? null,
    night: read.night ?? null,
    system: matchMedia('(prefers-color-scheme: dark)').matches,
  })
})()`
const night = async () => JSON.parse(await cdp.eval(NIGHT))
const isNight = (state) => /(^| )night( |$)/.test(state.cls) && /invert\(1\)/.test(state.filter)

/** The Reading popover's rows and their ticks. */
const rows = async () =>
  JSON.parse(
    await cdp.eval(
      `JSON.stringify([...document.querySelectorAll('.popover .reading-row')].map((b) => ({ label: (b.querySelector('span')?.textContent || '').trim(), tick: !!b.querySelector('.tick') })))`,
    ),
  )
const tickOf = (list, name) => list.find((r) => r.label.startsWith(name))?.tick === true
const openReading = async () => {
  await cdp.clickText('Reading \\(night')
  await sleep(350)
}

const settle = (ms = 700) => sleep(ms)

/* ------------------------- 1. the popover and the page ---------------------- */

await system('light')
await cdp.eval(`localStorage.setItem('inknote.reading', JSON.stringify({ night: false, auto: false, spread: false, hand: 'right' }))`)
await cdp.send('Page.reload')
for (let i = 0; i < 40 && !(await cdp.eval('!!document.querySelector(".library")')); i++) await sleep(200)
await settle()

await cdp.clickText('New Notebook')
await sleep(700)
await cdp.clickText('Create notebook')
for (let i = 0; i < 40 && !(await cdp.eval('!!document.querySelector(".page-view")')); i++) await sleep(200)
await settle()
const day = await night()
check(
  'the page starts in daylight on a light device',
  !isNight(day) && day.cls === 'page-transform' && day.system === false,
  `${day.cls}, device dark ${day.system}`,
)

await openReading()
const baseRows = await rows()
check(
  'the Reading popover carries the link beside Night mode',
  baseRows.length >= 4 && baseRows.some((r) => r.label.startsWith('Follow the system')) && !tickOf(baseRows, 'Follow the system'),
  baseRows.map((r) => r.label.slice(0, 14)).join(' | '),
)

/* ---------------------- 2. the link, and the device's hand ------------------ */

await cdp.clickText('Follow the system')
await settle()
const linked = await night()
check(
  'taking the link on a light device leaves the page in daylight',
  !isNight(linked) && linked.auto === true && linked.night === false,
  `auto ${linked.auto}, night ${linked.night}`,
)

await system('dark')
await settle()
const darkNow = await night()
check('the device turning dark turns the page with it, live', isNight(darkNow), `${darkNow.cls} → ${darkNow.filter}`)
check('...and only the page: the chrome stays in daylight colours', darkNow.chrome === 'none', darkNow.chrome)
await cdp.shot('90-night-followed')
const linkedRows = await rows()
check(
  '...and both switches show where the page is',
  tickOf(linkedRows, 'Night mode') && tickOf(linkedRows, 'Follow the system'),
  linkedRows.map((r) => `${r.label.slice(0, 12)}=${r.tick}`).join(' '),
)

await system('light')
await settle()
const backDay = await night()
check('the device turning light again brings daylight back', !isNight(backDay) && backDay.auto === true, `${backDay.cls}, auto still ${backDay.auto}`)

/* ----------------------- 3. the app opening again --------------------------- */

await system('dark')
await sleep(500)
await cdp.send('Page.reload')
for (let i = 0; i < 40 && !(await cdp.eval('!!document.querySelector(".page-view")')); i++) await sleep(250)
await settle(1100)
const reloaded = await night()
check(
  'a reload on a dark device comes up in night mode',
  isNight(reloaded) && reloaded.auto === true && reloaded.system === true,
  `${reloaded.cls}, auto ${reloaded.auto}`,
)
await cdp.shot('91-night-after-reload')

await system('light')
await settle()
check('...and the link is still listening after a reload', !isNight(await night()))

/* ------------------- 4. a hand on the switch drops the link ----------------- */

// the device is light and the link is on, so the page is in daylight: turn the device dark and
// let the link bring night back, then take the switch into your own hands
await system('dark')
await settle()
check('the link follows the device back to night', isNight(await night()))

await cdp.key('n')
await sleep(250)
const manual = await night()
const toast = await cdp.eval(`document.querySelector('.toast')?.textContent || ''`)
check(
  '`N` is a manual choice: it lights the page and drops the link',
  !isNight(manual) && manual.auto === false && manual.night === false,
  `auto ${manual.auto}, night ${manual.night}`,
)
check('...and it says so', /Night mode off/.test(toast) && /not following the system/.test(toast), toast)

await system('light')
await settle()
await system('dark')
await settle()
const ignored = await night()
check('...and the device no longer moves the page', !isNight(ignored) && ignored.auto === false, ignored.cls)

/* ----------------------- 5. the link back, by the switch -------------------- */

// `N` left the popover shut and the settings manual: the switch alone turns the link back on
await openReading()
await cdp.clickText('Follow the system')
await settle()
const relinked = await night()
check(
  'the link picks the device up straight away',
  isNight(relinked) && relinked.auto === true,
  `auto ${relinked.auto}, ${relinked.cls}`,
)

await cdp.clickText('Follow the system')
await settle()
const unlinked = await night()
check('taking the link off keeps the look the reader has', isNight(unlinked) && unlinked.auto === false, `auto ${unlinked.auto}, ${unlinked.cls}`)
await system('light')
await settle()
check('...and the page stays where it was left', isNight(await night()))
await cdp.shot('92-night-unlinked')

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' | '))

/* ------------------------------ 6. cleaning up ------------------------------ */

await system('light')
await cdp.eval(`localStorage.setItem('inknote.reading', JSON.stringify({ night: false, auto: false, spread: false, hand: 'right' }))`)
const madeId = await cdp.eval(`location.hash.replace('#/nb/', '')`)
await cdp.eval(`(async () => {
  const db = await import('/src/store/db.ts')
  await db.deleteNotebook(${JSON.stringify(madeId)})
})()`)
await sleep(600)
const left = await cdp.eval(`(async () => {
  const handle = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = handle.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  return nbs.some((n) => n.id === ${JSON.stringify(madeId)})
})()`)
check('the notebook the run made is gone again', left === false)

const good = results.filter(Boolean).length
console.log(`\nsummary: ${good}/${results.length} passed`)
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(good === results.length ? 0 : 1)
