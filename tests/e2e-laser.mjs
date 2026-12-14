// Laser pointer e2e: a presentation tool that leaves a bright trail on the page — light, not
// ink. The checks here are about what makes it a laser rather than a pen: the line is bright and
// stays lit for as long as the pointer is down (it never dims behind the hand), the moment the
// pointer lifts the whole trail fades away together after the seconds the reader picked, it has
// a white-hot tail behind the tip whose length and thickness are settings too, it comes in five
// colours — and none of it is ever committed: no stroke, no undo entry, nothing that survives a
// reload. The pen palette is covered here as well, because it is the other half of "pick the pen
// you want".
//
// The suite works in page coordinates the way a writer does, so it only needs the part of the
// page the stage is showing (the app opens filled to the screen).
const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await (await import('node:fs/promises')).mkdir(OUT, { recursive: true })

class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); this.errors = []; ws.onmessage = (m) => this._m(m.data) }
  static async open(u) { const ws = new WebSocket(u); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej }); return new CDP(ws) }
  _m(d) {
    const m = JSON.parse(d)
    if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result); return }
    if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text)
  }
  send(method, params = {}) { const id = ++this.seq; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(e) { const r = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value }
  async shot(name) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); await (await import('node:fs/promises')).writeFile(`${OUT}/${name}.png`, Buffer.from(r.data, 'base64')) }
  async pen(type, x, y, force = 0.5) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force })
  }
  async click(x, y) { await this.pen('mousePressed', x, y); await this.pen('mouseReleased', x, y) }
  async bounds(expr) { return JSON.parse(await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }) })()`)) }
  async clickExpr(expr) {
    const b = await this.bounds(expr)
    if (!b) throw new Error('no box for ' + expr)
    await this.click(b.x, b.y)
    await sleep(220)
  }
  async clickText(re) {
    const b = await this.bounds(`[...document.querySelectorAll('button')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`)
    if (!b) throw new Error('button not found: ' + re)
    await this.click(b.x, b.y)
    await sleep(240)
  }
  async key(key) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) })
    await sleep(220)
  }
}

const results = []
const check = (label, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`) }

const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json()
const cdp = await CDP.open(t.webSocketDebuggerUrl)
await cdp.send('Page.enable')
// a headless tab in the background produces no frames, so an rAF-driven paint (the fade) stalls
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
await sleep(1500)

const strokeCount = `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const all = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  return all.reduce((n, p) => n + p.strokes.length, 0)
})()`
/** what is on the laser layer: how much light, how much of it is the white-hot core, where it
 *  is, and how the light is spread along the drawn path in five bands (oldest to newest). A
 *  core pixel is a whitish one — the laser colour mixed well towards white — so a pure red or
 *  green line is never mistaken for its own hot centre. */
const laserStats = `(() => {
  const c = document.querySelector('canvas[data-layer="laser"]')
  if (!c) return null
  const ctx = c.getContext('2d')
  const d = ctx.getImageData(0, 0, c.width, c.height).data
  let n = 0, core = 0, coreMinX = 1e9, minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, r = 0, g = 0, b = 0
  const px = []
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3]
    if (a <= 12) continue
    n++
    r += d[i]; g += d[i + 1]; b += d[i + 2]
    const x = (i / 4) % c.width, y = Math.floor(i / 4 / c.width)
    px.push([x, a])
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    if (a > 150 && Math.min(d[i], d[i + 1], d[i + 2]) > 140) { core++; if (x < coreMinX) coreMinX = x }
  }
  // five bands across the drawn trail, oldest to newest
  const BANDS = 5
  const bands = new Array(BANDS).fill(0)
  const span = Math.max(1, maxX - minX + 1)
  for (const [x, a] of px) bands[Math.min(BANDS - 1, Math.floor(((x - minX) / span) * BANDS))] += a
  const s = c.getBoundingClientRect()
  const k = c.width / (s.width || c.width)
  return {
    n, core, coreMinX, bands, w: c.width, h: c.height, minX, maxX, minY, maxY,
    avg: n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : [0, 0, 0],
    css: { left: s.left, top: s.top, scale: k },
  }
})()`
/** FNV-1a over every byte of the laser layer. With the pointer down and still, two calls must
 *  return the same number: a laser does not dim behind the hand. */
const digestLaser = `(() => {
  const c = document.querySelector('canvas[data-layer="laser"]')
  if (!c) return 0
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
  let hash = 2166136261
  for (let i = 0; i < d.length; i++) { hash ^= d[i]; hash = Math.imul(hash, 16777619) }
  return hash >>> 0
})()`
/** move one of the laser's sliders the way a reader would */
const setSlider = (label, value) => cdp.eval(`(() => {
  const el = document.querySelector('input[aria-label=${JSON.stringify(label)}]')
  const proto = Object.getPrototypeOf(el)
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(${value}))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return el.value
})()`)

/* ------------------------------ the editor -------------------------------- */
const nbId = await cdp.eval(`(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  return nbs.length ? nbs.sort((a, b) => b.updatedAt - a.updatedAt)[0].id : null
})()`)
if (nbId) {
  await cdp.eval(`location.hash = '#/nb/' + encodeURIComponent(${JSON.stringify(nbId)})`)
  await sleep(1700)
} else {
  await cdp.clickText('New Notebook')
  await cdp.clickText('Create notebook')
  await sleep(1700)
}
check('editor open', await cdp.eval('!!document.querySelector(".page-view")'))

/* ---------------------------- 1. the pen palette --------------------------- */
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
check('the pen button opens the pen palette', await cdp.eval(`!!document.querySelector('.pen-palette')`))
check('the palette lists every pen', (await cdp.eval(`document.querySelectorAll('.pen-palette-btn').length`)) === 8)
check(
  'the palette shows what each pen is',
  await cdp.eval(`[...document.querySelectorAll('.pen-palette-btn')].every((b) => (b.textContent || '').length > 12)`),
)
await cdp.shot('30-pen-palette')
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Fountain/.test(b.textContent))`)
check('picking a pen closes the palette', !(await cdp.eval(`!!document.querySelector('.pen-palette')`)))
check(
  'the picked pen is the one in hand',
  /Fountain/.test(await cdp.eval(`document.querySelector('.nib-name')?.textContent || ''`)),
  await cdp.eval(`document.querySelector('.nib-name')?.textContent || ''`),
)
await cdp.clickExpr(`[...document.querySelectorAll('.tool-btn')].find((b) => /^Pen/.test(b.getAttribute('title') || ''))`)
await sleep(300)
await cdp.clickExpr(`[...document.querySelectorAll('.pen-palette-btn')].find((b) => /Ballpoint/.test(b.textContent))`)
await sleep(200)

/* ------------------------- 2. the trail glows and fades -------------------- */
const view = await cdp.eval(`(() => {
  const r = document.querySelector('.page-view').getBoundingClientRect()
  const s = document.querySelector('.stage').getBoundingClientRect()
  const top = Math.max(r.top, s.top)
  return { left: r.left, top, width: r.width, height: Math.min(r.bottom, s.bottom) - top }
})()`)
const y0 = view.top + view.height * 0.12

await cdp.key('l')
check('the L key hands over the laser', await cdp.eval(`document.querySelector('.tool-btn.active')?.getAttribute('title')?.startsWith('Laser')`))
check('the laser gets its own layer', await cdp.eval(`!!document.querySelector('canvas[data-layer="laser"]')`))
check('the laser has no ink layer of its own on the page', await cdp.eval(`document.querySelectorAll('.page-view canvas').length === 4`))

// the presets are remembered across runs (and the browser profile is shared), so start from a
// known laser: red, 2s fade, a half-second tail 10 units thick
await cdp.clickExpr(`document.querySelector('.swatch[title="Laser colour #ff3b30"]')`)
check('the fade time is a control', (await setSlider('Fade seconds', 2)) === '2')
check('the tail duration is a control', (await setSlider('Tail seconds', 0.5)) === '0.5')
check('the tail thickness is a control', (await setSlider('Tail thickness', 10)) === '10')

const strokes0 = await cdp.eval(strokeCount)
// a slow sweep, held down at the end: the trail must still be fully lit all the way back to
// where the sweep began — a laser does not dim behind the hand — and the fade may only start
// when the pointer lifts
await cdp.pen('mousePressed', view.left + view.width * 0.22, y0)
for (let i = 1; i <= 30; i++) {
  await cdp.pen('mouseMoved', view.left + view.width * (0.22 + 0.02 * i), y0 + Math.sin(i / 4) * 26)
  if (i < 30) await sleep(52)
}
const held = JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`))
check('the trail glows while the pointer is down', held && held.n > 300, held ? `${held.n} px` : 'no layer')
// the light is even along the whole line: the oldest band is as lit as the middle of it
check(
  'the trail does not fade behind the pointer while it is down',
  held && held.bands[0] > 0 && held.bands[0] >= held.bands[2] * 0.7,
  held ? held.bands.map((b) => Math.round(b / 1000) + 'k').join(' ') : '',
)
// the hot core is the tail — the last `tail` seconds of the path — not the whole trail: with a
// 0.5s tail on a ~1.5s sweep it may only start in the back half of it
const coreStart = held ? (held.coreMinX - held.minX) / Math.max(1, held.maxX - held.minX) : 0
check('the hot core is only the tail behind the tip', held && held.core > 0 && coreStart > 0.45, `core starts at ${Math.round(coreStart * 100)}% of the trail`)
// the trail has to sit where the pen was, in page coordinates: the layer's y centre must be
// within a few px of the pen's client y
const midY = held ? held.css.top + (held.minY + held.maxY) / 2 / held.css.scale : 0
check('the trail lands on the path the pen walked', held && Math.abs(midY - y0) < 40, `${Math.round(midY)} vs ${Math.round(y0)} px`)
await cdp.shot('31-laser-held')

// ...and it sits still: with the pointer resting, half a second later the layer is unchanged,
// however old the first samples of the trail now are
const heldDigest = await cdp.eval(digestLaser)
await sleep(500)
const heldDigest2 = await cdp.eval(digestLaser)
check('the light is unchanged while the pointer rests', heldDigest !== 0 && heldDigest === heldDigest2, `digest ${heldDigest} → ${heldDigest2}`)

await cdp.pen('mouseReleased', view.left + view.width * 0.82, y0)
await sleep(140)
const afterUp = JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`))
const upDigest = await cdp.eval(digestLaser)
check('lifting keeps the trail glowing', afterUp && afterUp.n > 200, `${afterUp?.n} px`)
check('the fade only starts when the pointer lifts', upDigest !== heldDigest2, `digest ${heldDigest2} → ${upDigest}`)
check('nothing was committed to the page', (await cdp.eval(strokeCount)) === strokes0, `${strokes0} strokes`)

// the default fade is 2s: still lit at 1s, gone well before 4s. The screenshot is taken between
// the two measurements, never before them: capture costs seconds on a loaded machine and the
// fade is a clock, so nothing may run between the lift and the reading it would age out.
await sleep(900)
const stillLit = JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`))
check('the trail is still fading a second later', stillLit && stillLit.n > 0, `${stillLit?.n} px about a second in`)
await cdp.shot('32-laser-fading')
await sleep(2600)
check('the trail has faded out on its own', JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`)).n === 0)

// a tap with no travel still leaves the spot under the pointer — and it fades like the rest
const tapX0 = view.left + view.width * 0.5
await cdp.pen('mousePressed', tapX0, y0)
await sleep(120)
const tapHeld = JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`))
await cdp.pen('mouseReleased', tapX0, y0)
const tapCx = tapHeld ? tapHeld.css.left + (tapHeld.minX + tapHeld.maxX) / 2 / tapHeld.css.scale : 0
check(
  'a laser tap leaves the spot under the pointer',
  tapHeld && tapHeld.n > 60 && Math.abs(tapCx - tapX0) < 12,
  `${tapHeld?.n} px at ${Math.round(tapCx)} (pointer at ${Math.round(tapX0)})`,
)
await sleep(2400)
check('the tapped spot fades out too', JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`)).n === 0)

/* --------------------- 3. colour, tail length, tail width ------------------ */
/** one quick sweep across the page, ending with the pen still down */
async function sweep(dy = 18) {
  await cdp.pen('mousePressed', view.left + view.width * 0.2, y0)
  for (let i = 1; i <= 26; i++) await cdp.pen('mouseMoved', view.left + view.width * (0.2 + 0.02 * i), y0 + dy * (i / 26))
  return JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`))
}
async function sweepEnd() {
  await cdp.pen('mouseReleased', view.left + view.width * 0.72, y0 + 18)
}

check('the laser comes in five colours', (await cdp.eval(`document.querySelectorAll('.swatches .swatch').length`)) === 5)
const red = await sweep()
await sweepEnd()
check('the red setting paints red light', red.avg[0] > 180 && red.avg[0] > red.avg[1] && red.avg[0] > red.avg[2], JSON.stringify(red.avg))

await cdp.clickExpr(`document.querySelector('.swatch[title="Laser colour #34c759"]')`)
const green = await sweep()
await sweepEnd()
check('the colour control changes the light', green.avg[1] > 180 && green.avg[1] > green.avg[0] && green.avg[1] > green.avg[2], JSON.stringify(green.avg))
await cdp.shot('33-laser-green')

await sleep(3800)
const thin = await sweep()
await sweepEnd()
await sleep(3800)
const set180 = await setSlider('Tail seconds', 1.8)
const set24 = await setSlider('Tail thickness', 24)
await sleep(200)
const fat = await sweep()
await sweepEnd()
check('a longer, thicker tail shows more hot core', set180 === '1.8' && set24 === '24' && fat.core > thin.core * 1.4, `${thin.core} → ${fat.core} core px`)
check('a thicker tail is wider across the page', fat.maxY - fat.minY > 40, `${fat.maxY - fat.minY} px`)
await cdp.shot('34-laser-tail')

/* ---------------------- 4. nothing survives the laser ---------------------- */
await sleep(200)
await cdp.eval(`location.reload()`)
await sleep(1900)
const reloaded = JSON.parse(await cdp.eval(`JSON.stringify(${laserStats})`))
check('a reload leaves no trace of the trail', !reloaded || reloaded.n === 0, reloaded ? `${reloaded.n} px` : 'no layer (pen in hand)')
check('and no strokes either', (await cdp.eval(strokeCount)) === strokes0, `${strokes0} strokes`)
const stored = await cdp.eval(`JSON.parse(localStorage.getItem('inknote.presets') || '{}').laser || null`)
check('but the laser settings are remembered', !!stored && stored.tail === 1.8 && stored.tailWidth === 24, JSON.stringify(stored))

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' || '))
console.log('\nsummary:', results.filter(Boolean).length + '/' + results.length, 'passed')
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(results.every(Boolean) ? 0 : 1)
