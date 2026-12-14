// Durability e2e: the paths that exist so work which looks saved is saved.
//
//   * the save indicator beside the title: it reports a write that landed ("Saved") and the
//     state survives a reload with no edits
//   * a render error lands on the crash screen instead of a blank page, and "Go to the
//     library" recovers without a reload (the dev-only crash probe throws a real render error)
//   * a failed background task (a rejected promise) raises the one storage-health banner,
//     which can be dismissed
//   * the Storage panel reports this device's usage, breaks it down by notebook, and names
//     the database schema
//   * the library nudges for a backup when it has never had one, and a recorded backup
//     silences the nudge
//
// It creates and deletes one fixture notebook, and leaves `lastBackupAt` recorded.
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
    if (m.method === 'Page.javascriptDialogOpening') void this.send('Page.handleJavaScriptDialog', { accept: true })
    if (m.method === 'Runtime.exceptionThrown') this.errors.push('exception: ' + (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(n) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(`${OUT}/${n}.png`, Buffer.from(r.data, 'base64')) }
  async mouse(type, x, y) { await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }) }
  async click(x, y) { await this.mouse('mousePressed', x, y); await this.mouse('mouseReleased', x, y); await sleep(200) }
  async clickExpr(expr) {
    const b = JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) })()`))
    if (!b) throw new Error('control not found: ' + expr)
    await this.click(b.x, b.y)
  }
}

const results = []
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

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

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1600)

const SAVE_PILL = `(() => {
  const p = document.querySelector('.save-pill')
  return p ? JSON.stringify({ state: p.dataset.save, label: p.querySelector('.save-label')?.textContent, retry: !!p.querySelector('.save-retry') }) : null
})()`

let fixtureId = null
try {
  /* --------------------- 1. the save indicator beside the title ---------- */

  await waitFor(cdp, `!!document.querySelector('.library')`, 30000, 'the library to boot')
  await cdp.clickExpr(`[...document.querySelectorAll('.lib-actions .pill-btn')].find((b) => /New Notebook/.test(b.textContent))`)
  await waitFor(cdp, `!!document.querySelector('.modal input')`, 8000, 'the new-notebook dialog')
  await cdp.eval(`(() => {
    const i = document.querySelector('.modal input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(i, 'Durability Fixture')
    i.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await cdp.clickExpr(`[...document.querySelectorAll('.modal .pill-btn.primary')].find((b) => /Create notebook/.test(b.textContent))`)
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 20000, 'the editor to open')
  // The app opens the page filled to the screen; these checks work in page coordinates, so
  // take the whole page first (Fit to screen).
  await cdp.clickExpr(`document.querySelector('button[title="Fit to screen"]')`)
  await sleep(700)
  fixtureId = await cdp.eval(`location.hash.replace('#/nb/', '')`)
  check('editor opens for the new notebook', !!fixtureId, fixtureId)

  const pillAtRest = JSON.parse(await cdp.eval(SAVE_PILL))
  check('a save indicator sits beside the title', !!pillAtRest, JSON.stringify(pillAtRest))

  // draw a stroke; the debounced write is visible as "saving", then lands as "saved"
  const view = await cdp.eval(`(() => { const r = document.querySelector('.page-view').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()`)
  const y0 = view.top + view.height * 0.4
  await cdp.mouse('mousePressed', view.left + 100, y0)
  for (let i = 1; i <= 16; i++) await cdp.mouse('mouseMoved', view.left + 100 + i * 12, y0 + Math.sin(i / 3) * 10)
  await cdp.mouse('mouseReleased', view.left + 292, y0)
  const saving = JSON.parse(await cdp.eval(SAVE_PILL))
  const landed = JSON.parse(await waitFor(cdp, `(() => { const p = document.querySelector('.save-pill'); return p && p.dataset.save === 'saved' ? ${SAVE_PILL} : null })()`, 6000, 'the write to land'))
  check(
    'the indicator goes from writing to saved',
    saving.state === 'saving' && landed.state === 'saved' && landed.label === 'Saved' && !landed.retry,
    `${saving.state} → ${landed.state} ("${landed.label}")`,
  )
  await cdp.shot('60-saved')

  // a reload with nothing queued comes back with the notebook still saved (and no prompt)
  await cdp.send('Page.reload')
  await sleep(600) // let the navigation commit: an eval that lands on the old document would lie
  await waitFor(cdp, `!!document.querySelector('.page-view')`, 30000, 'the notebook to reopen after the reload')
  // ...and once more, for the reopened notebook (the page comes back filled to the screen)
  await cdp.clickExpr(`document.querySelector('button[title="Fit to screen"]')`)
  await sleep(700)
  const afterReload = JSON.parse(await waitFor(cdp, SAVE_PILL, 8000, 'the save indicator after the reload'))
  check('after a reload the work is still saved', afterReload.label === 'Saved', JSON.stringify(afterReload))

  /* ----------------------- 2. a crash has a way back ---------------------- */

  await cdp.eval(`window.__inknoteCrash()`)
  await waitFor(cdp, `!!document.querySelector('.crash-screen')`, 8000, 'the crash screen')
  const crash = JSON.parse(await cdp.eval(`(() => JSON.stringify({
    title: document.querySelector('.crash-card h1')?.textContent || '',
    reload: !!document.querySelector('[data-crash-reload]'),
    recover: !!document.querySelector('[data-crash-recover]'),
    detail: document.querySelector('[data-crash-details] pre')?.textContent || '',
  }))()`))
  check('a render error lands on the recovery screen', /problem/i.test(crash.title), crash.title)
  check(
    'the screen offers both ways out, with the details',
    crash.reload && crash.recover && /crash probe/.test(crash.detail),
    crash.detail.split('\n')[0],
  )
  await cdp.clickExpr(`document.querySelector('[data-crash-recover]')`)
  await waitFor(cdp, `!!document.querySelector('.library')`, 15000, 'the library after recovery')
  check('recovery returns to the library without a reload', !(await cdp.eval(`!!document.querySelector('.crash-screen')`)))
  await cdp.shot('61-recovered')

  /* --------------------- 3. one banner for any failure -------------------- */

  await cdp.eval(`void Promise.reject(new Error('durability test: deliberate rejection'))`)
  const banner = JSON.parse(await waitFor(cdp, `(() => {
    const b = document.querySelector('[data-health]')
    return b ? JSON.stringify({ kind: b.dataset.health, text: b.textContent }) : null
  })()`, 8000, 'the health banner'))
  check(
    'a failed background task raises the one banner',
    /deliberate rejection/.test(banner.text) && banner.kind === 'other',
    `${banner.kind}: ${banner.text.slice(0, 80)}`,
  )
  await cdp.clickExpr(`document.querySelector('.hb-close')`)
  await sleep(300)
  check('the banner can be dismissed', !(await cdp.eval(`!!document.querySelector('[data-health]')`)))

  /* ------------------------ 4. the storage panel -------------------------- */

  await cdp.clickExpr(`[...document.querySelectorAll('.lib-actions .pill-btn')].find((b) => /Storage/.test(b.textContent))`)
  await waitFor(cdp, `!!document.querySelector('.modal .usage-text')`, 10000, 'the storage numbers')
  const storage = JSON.parse(await cdp.eval(`(() => JSON.stringify({
    usage: document.querySelector('.usage-text')?.textContent?.trim() || '',
    rows: [...document.querySelectorAll('.modal .info-row')].map((r) => r.textContent),
    bar: !!document.querySelector('.usage-fill'),
  }))()`))
  check('the Storage panel reports this device and its bar', /of .* used/.test(storage.usage) && storage.bar, storage.usage)
  check(
    'it breaks the storage down, schema included',
    storage.rows.length >= 6 && storage.rows.some((r) => /Database schema/.test(r)),
    `${storage.rows.length} rows`,
  )
  await cdp.shot('62-storage')
  await cdp.clickExpr(`document.querySelector('.modal-head .icon-btn')`)
  await sleep(300)

  /* ------------------------ 5. the backup nudge --------------------------- */

  // the nudge is for a library with no recent backup: make that true even when an earlier
  // suite (or an earlier run on this profile) recorded one, so the suite stands alone
  await cdp.eval(`(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
    await new Promise((res, rej) => {
      const tx = db.transaction('meta', 'readwrite')
      tx.objectStore('meta').delete('lastBackupAt')
      tx.oncomplete = res
      tx.onerror = () => rej(tx.error)
    })
    return true
  })()`)
  await cdp.send('Page.reload')
  await sleep(600) // let the navigation commit: an eval that lands on the old document would lie
  await waitFor(cdp, `!!document.querySelector('.library')`, 30000, 'the library after the reload')
  await waitFor(cdp, `!!document.querySelector('.lib-note')`, 8000, 'the backup nudge')
  const nudge = await cdp.eval(`document.querySelector('.lib-note')?.textContent || ''`)
  check('the library nudges for a backup it has never had', /back up/i.test(nudge) && /Back up now/.test(nudge), nudge.slice(0, 80))

  // dismissing it silences it for the session; recording a backup silences it for good
  await cdp.clickExpr(`document.querySelector('.lib-note .icon-btn')`)
  await sleep(300)
  check('the nudge can be dismissed', !(await cdp.eval(`!!document.querySelector('.lib-note')`)))
  await cdp.eval(`(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
    await new Promise((res, rej) => {
      const tx = db.transaction('meta', 'readwrite')
      tx.objectStore('meta').put({ key: 'lastBackupAt', value: Date.now() })
      tx.oncomplete = res
      tx.onerror = () => rej(tx.error)
    })
    return true
  })()`)
  await cdp.send('Page.reload')
  await sleep(600) // let the navigation commit: an eval that lands on the old document would lie
  await waitFor(cdp, `!!document.querySelector('.library')`, 30000, 'the library after the reload')
  await sleep(600)
  check('a recorded backup silences the nudge', !(await cdp.eval(`!!document.querySelector('.lib-note')`)))
  await cdp.shot('63-no-nudge')

  /* ------------------------- 6. the fixtures leave ------------------------ */

  await cdp.eval(`window.confirm = () => true`)
  const cardExpr = `[...document.querySelectorAll('.nb-card')].find((c) => /Durability Fixture/.test(c.textContent))`
  // a run that crashed before this point can leave one behind; the end state must be none
  for (let i = 0; i < 5 && (await cdp.eval(`!!${cardExpr}`)); i++) {
    await cdp.clickExpr(`${cardExpr}?.querySelector('.nb-menu-wrap button')`)
    await sleep(300)
    await cdp.clickExpr(`[...document.querySelectorAll('.menu-item')].find((b) => /Delete/.test(b.textContent))`)
    await sleep(1200)
  }
  check('the fixture notebook is deleted again', !(await cdp.eval(`!!${cardExpr}`)))
} catch (e) {
  check('the suite ran to the end', false, String((e && e.message) || e))
}

// React reports the intentionally crashed render in the console, and the rejection above is
// the suite's own; everything else must be silent.
const unexpected = cdp.errors.filter((e) => !/crash probe|durability test|The above error/.test(String(e)))
check('no runtime errors', unexpected.length === 0, unexpected.slice(0, 3).join(' || '))

console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
