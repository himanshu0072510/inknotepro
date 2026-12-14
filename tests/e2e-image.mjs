// Pictures on the page e2e: a photograph glued to the sheet.
//
//   - the Insert picture button opens the reader's own files and places what they pick —
//     centred on the sheet, fitted to it, and never blown up past its own pixels;
//   - a picture is an object like the ink around it: the select tool picks it up, the corner
//     grips resize it, the stem turns it with the same 15° magnet the strokes get, and it
//     moves with the page in page units;
//   - it paints from its own bytes in the database — checked quadrant by quadrant off the ink
//     layer, and again after a reload — and the page record carries the reference, not the
//     bitmap: the bytes live in their own store;
//   - the partial eraser leaves a picture whole (it is an object, not a line of ink) while the
//     whole-stroke rubber takes it in one piece, and one undo brings it back pixel for pixel;
//   - the export carries it, and deleting the notebook takes its bytes with it.
//
// The picture is made here, in the runner, rather than checked in: a PNG is a header and one
// deflated block of scanlines, and four flat coloured quadrants are exactly what a test can
// find again on a canvas.
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

const PORT = Number(process.env.CDP_PORT || 9333)
const APP = process.env.APP_URL || 'http://127.0.0.1:5175/'
const OUT = process.env.OUT_DIR || '/tmp/inknote-e2e'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await (await import('node:fs/promises')).mkdir(OUT, { recursive: true })

/* ------------------------------- the fixture ------------------------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function makePng(w, h, pixel) {
  const stride = w * 4 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixel(x, y)
      const o = y * stride + 1 + x * 4
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = b
      raw[o + 3] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Four flat colours, one per quadrant, with a black frame around them. */
const QUAD = { nw: [200, 30, 30], ne: [30, 100, 200], sw: [30, 140, 60], se: [240, 192, 32] }
const PIC_W = 1000
const PIC_H = 700
const PIC = `${OUT}/picture-fixture.png`
writeFileSync(
  PIC,
  makePng(PIC_W, PIC_H, (x, y) => {
    const edge = 4
    if (x < edge || y < edge || x >= PIC_W - edge || y >= PIC_H - edge) return [0, 0, 0, 255]
    const top = y < PIC_H / 2
    const left = x < PIC_W / 2
    return [...(top ? (left ? QUAD.nw : QUAD.ne) : left ? QUAD.sw : QUAD.se), 255]
  }),
)
const PIC_BYTES = statSync(PIC).size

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
  /** A pointer drag with the mouse: pictures are for the off hand, the stylus draws. */
  async mouse(type, x, y) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  }
  async dragTo(from, to, steps = 8) {
    await this.mouse('mousePressed', from[0], from[1])
    for (let i = 1; i <= steps; i++) {
      await this.mouse('mouseMoved', from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps)
      await sleep(18)
    }
    await this.mouse('mouseReleased', to[0], to[1])
    await sleep(420)
  }
  async box(expr) {
    return JSON.parse(
      await this.eval(`(() => { const el = ${expr}; if (!el) return 'null'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height }) })()`),
    )
  }
  async clickText(re) {
    const b = await this.box(
      `[...document.querySelectorAll('button, label')].find((e) => new RegExp(${JSON.stringify(re)}, 'i').test(((e.getAttribute('title') || '') + ' ' + (e.textContent || '')).trim()) && e.offsetParent !== null)`,
    )
    if (!b) throw new Error('control not found: ' + re)
    await this.click(b.x, b.y)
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
// a headless tab in the background produces no frames, so canvas work stalls without this
await cdp.send('Page.bringToFront')
await cdp.send('Runtime.enable')
await cdp.send('DOM.enable')
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await sleep(1400)

/* --------------------------------- probes --------------------------------- */

/** The page's strokes and the stored pictures, straight out of IndexedDB. */
const MODEL = `(async () => {
  const nbId = location.hash.replace('#/nb/', '')
  const db = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = db.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  const meta = nbs.find((n) => n.id === nbId) || null
  const pages = await new Promise((res) => { const r = db.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const images = db.objectStoreNames.contains('images')
    ? await new Promise((res) => { const r = db.transaction('images','readonly').objectStore('images').getAll(); r.onsuccess = () => res(r.result) })
    : []
  const page = pages.find((p) => p.notebookId === nbId) || { strokes: [] }
  const round = (v) => Math.round(v * 100) / 100
  return JSON.stringify({
    nbId,
    pageW: meta?.pageW || 0,
    pageH: meta?.pageH || 0,
    strokes: page.strokes.length,
    pics: page.strokes.filter((s) => s.picture).map((s) => ({
      fileId: s.picture.fileId,
      naturalW: s.picture.naturalW,
      naturalH: s.picture.naturalH,
      points: s.points.map((p) => [round(p.x), round(p.y)]),
      pointsRaw: s.points.map((p) => [p.x, p.y]),
    })),
    record: JSON.stringify(page).length,
    images: images.filter((i) => i.notebookId === nbId).map((i) => ({ id: i.id, nb: i.notebookId, name: i.name, mime: i.mime, bytes: i.data?.byteLength || 0 })),
    imagesAll: images.length,
  })
})()`
const model = async () => JSON.parse(await cdp.eval(MODEL))
const settled = async () => {
  for (let i = 0; i < 40; i++) {
    if (/Saved/.test(await cdp.eval(`document.querySelector('.save-label')?.textContent?.trim() || ''`))) return
    await sleep(100)
  }
}
/** Undo, and give the autosave a moment: the page is read back out of IndexedDB. */
const undo = async () => {
  await cdp.clickText('Undo \\(Ctrl\\+Z\\)')
  await sleep(900)
  await settled()
}
/** Where the page is on screen, and page units -> client pixels. */
const view = async () =>
  JSON.parse(
    await cdp.eval(`(() => { const v = document.querySelector('.page-view'); const r = v.getBoundingClientRect(); return JSON.stringify({ left: r.left, top: r.top, w: r.width, h: r.height, pw: v.offsetWidth, ph: v.offsetHeight, scale: r.width / v.offsetWidth }) })()`),
  )
const at = (v, x, y) => [v.left + x * v.scale, v.top + y * v.scale]

/** The picture's box in page units, from the three corners of its stroke. */
const rectOf = (pic) => {
  const [a, b, c] = pic.points
  return { x: a[0], y: a[1], w: b[0] - a[0], h: c[1] - a[1] }
}
const angleOf = (pic) => {
  const [a, b] = pic.points
  return (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI
}

/** Pixels of one flat colour on a layer, inside a box given in client coordinates. */
const colourIn = (layer) => (x0, y0, x1, y1, colour) => `(() => {
  const c = document.querySelector('canvas[data-layer="${layer}"]')
  if (!c) return -1
  const r = c.getBoundingClientRect()
  const sx = c.width / r.width, sy = c.height / r.height
  const x = Math.max(0, Math.round((${x0} - r.left) * sx))
  const y = Math.max(0, Math.round((${y0} - r.top) * sy))
  const w = Math.max(1, Math.round((${x1} - ${x0}) * sx))
  const h = Math.max(1, Math.round((${y1} - ${y0}) * sy))
  const d = c.getContext('2d').getImageData(x, y, Math.min(w, c.width - x), Math.min(h, c.height - y)).data
  const wr = ${colour[0]}, wg = ${colour[1]}, wb = ${colour[2]}
  let n = 0
  for (let i = 0; i < d.length; i += 4) {
    if (Math.abs(d[i] - wr) < 8 && Math.abs(d[i + 1] - wg) < 8 && Math.abs(d[i + 2] - wb) < 8) n++
  }
  return n
})()`

/**
 * How much of each quadrant colour the ink layer is painting, in the picture's own frame: the
 * windows are placed along the picture's two edges, so they follow it through a resize, a turn
 * or a reload and can be compared with one another pixel for pixel.
 */
const quadrants = async () => {
  const v = await view()
  const m = await model()
  const pic = m.pics[0]
  if (!pic) return null
  const [a, b, c] = pic.pointsRaw // top-left, top-right, bottom-left
  const ux = b[0] - a[0]
  const uy = b[1] - a[1]
  const vx = c[0] - a[0]
  const vy = c[1] - a[1]
  const w = Math.hypot(ux, uy) * 0.06
  const h = Math.hypot(vx, vy) * 0.06
  const counts = {}
  for (const [name, u, w2] of [
    ['nw', 0.25, 0.25],
    ['ne', 0.75, 0.25],
    ['sw', 0.25, 0.75],
    ['se', 0.75, 0.75],
  ]) {
    const px = a[0] + ux * u + vx * w2
    const py = a[1] + uy * u + vy * w2
    const p0 = at(v, px - w, py - h)
    const p1 = at(v, px + w, py + h)
    counts[name] = await cdp.eval(colourIn('ink')(p0[0], p0[1], p1[0], p1[1], QUAD[name]))
  }
  return counts
}

/* -------------------------------- the editor ------------------------------- */

await cdp.clickText('New Notebook')
await sleep(700)
await cdp.clickText('Create notebook')
for (let i = 0; i < 40 && !(await cdp.eval('!!document.querySelector(".page-view")')); i++) await sleep(200)
check('editor open', await cdp.eval('!!document.querySelector(".page-view")'))
await cdp.clickText('Fit to screen')
await sleep(600)

/* --------------------------- 1. the button and its picker ------------------- */

const btn = JSON.parse(
  await cdp.eval(`(() => {
    const b = document.querySelector('.image-btn')
    const i = document.querySelector('.image-input')
    if (!b || !i) return JSON.stringify({ missing: true })
    return JSON.stringify({
      title: b.getAttribute('title') || '',
      tool: b.classList.contains('tool-btn'),
      accept: i.getAttribute('accept') || '',
      type: i.type,
      hidden: getComputedStyle(i).display === 'none',
      active: document.querySelector('.tool-btn.active')?.getAttribute('title') || '',
    })
  })()`),
)
check('the tool row carries an insert-picture button', btn.missing !== true && btn.title.length > 0, btn.title)
check('...which is not a tool: the pen stays in hand', btn.tool === false && /^Pen/.test(btn.active), btn.active)
check('...and opens a picker of the pictures on this device', btn.type === 'file' && /image/.test(btn.accept) && btn.hidden, `${btn.accept}, hidden ${btn.hidden}`)

/* ---------------------------- 2. placing a picture -------------------------- */

const before = await model()
const { root } = await cdp.send('DOM.getDocument')
const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.image-input' })
await cdp.send('DOM.setFileInputFiles', { files: [PIC], nodeId })
await sleep(1500)
await settled()
const placed = await model()
const pic = placed.pics[0]
const rect = pic ? rectOf(pic) : null

check('placing a picture puts it on the page', placed.strokes === before.strokes + 1 && !!pic, `${placed.strokes} stroke(s)`)
check(
  '...as an object, not a line of ink',
  !!pic && pic.points.length === 3 && pic.points.every((p) => p[0] > 0 && p[0] < placed.pageW && p[1] > 0 && p[1] < placed.pageH),
  pic ? `${pic.points.length} corners` : '',
)
check(
  '...centred on the sheet',
  !!rect && Math.abs(rect.x + rect.w / 2 - placed.pageW / 2) < 1 && Math.abs(rect.y + rect.h / 2 - placed.pageH / 2) < 1,
  rect ? `centre ${(rect.x + rect.w / 2).toFixed(1)}, ${(rect.y + rect.h / 2).toFixed(1)} of ${placed.pageW}×${placed.pageH}` : '',
)
check(
  '...fitted to it, keeping its own shape and never blown up',
  !!rect &&
    Math.abs(rect.w - placed.pageW * 0.7) < 0.5 &&
    Math.abs(rect.w / rect.h - PIC_W / PIC_H) < 0.001,
  rect ? `${rect.w.toFixed(1)} × ${rect.h.toFixed(1)} units for a ${PIC_W}×${PIC_H} picture` : '',
)
check(
  'its bytes live in their own store, not in the page record',
  placed.images.length === 1 &&
    placed.images[0].id === pic?.fileId &&
    placed.images[0].nb === placed.nbId &&
    placed.images[0].bytes === PIC_BYTES &&
    placed.record < 4000,
  placed.images.length
    ? `${placed.images[0].mime}, ${placed.images[0].bytes} bytes for ${placed.images[0].nb} (of ${placed.imagesAll} stored); page record ${placed.record} chars`
    : 'no image stored',
)
check(
  'the select tool has it, ready to place — the picture lands selected, with its grips',
  /^Select/.test(await cdp.eval(`document.querySelector('.tool-btn.active')?.getAttribute('title') || ''`)) &&
    /1 stroke selected/.test(await cdp.eval(`document.querySelector('.sel-actions')?.textContent || ''`)),
  await cdp.eval(`document.querySelector('.sel-actions')?.textContent || ''`),
)

/* ------------------------- 2b. the other two doors -------------------------- */

// The picker is one way in; a file dropped on the page and a picture on the clipboard are the
// other two the insert menu names. Both are checked with a real DataTransfer holding the very
// same fixture, so the page sees the file the browser would hand it.
const PIC_B64 = readFileSync(PIC).toString('base64')
const doors = JSON.parse(
  await cdp.eval(`(async () => {
    const bytes = Uint8Array.from(atob('${PIC_B64}'), (c) => c.charCodeAt(0))
    const file = (name) => new File([bytes], name, { type: 'image/png' })
    const withFile = (name) => { const d = new DataTransfer(); d.items.add(file(name)); return d }
    const stage = document.querySelector('.stage')

    // a drag over the stage is claimed as soon as it carries files, so the browser does not
    // navigate away to open the file instead of letting the page have it
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: withFile('dropped.png') })
    stage.dispatchEvent(over)
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: withFile('dropped.png') })
    stage.dispatchEvent(drop)

    const paste = new ClipboardEvent('paste', { clipboardData: withFile('pasted.png'), bubbles: true, cancelable: true })
    window.dispatchEvent(paste)

    // text on the clipboard is not the page's business: it stays for whoever wants it
    const tdt = new DataTransfer()
    tdt.setData('text/plain', 'a line of text')
    const text = new ClipboardEvent('paste', { clipboardData: tdt, bubbles: true, cancelable: true })
    window.dispatchEvent(text)

    return JSON.stringify({ over: over.defaultPrevented, drop: drop.defaultPrevented, paste: paste.defaultPrevented, text: text.defaultPrevented })
  })()`),
)
await sleep(1600)
await settled()
const viaDoors = await model()
check(
  'a file dropped on the page is claimed, not opened',
  doors.over === true && doors.drop === true,
  `dragover claimed ${doors.over}, drop claimed ${doors.drop}`,
)
check(
  'a picture on the clipboard lands without a picker — text is left alone',
  doors.paste === true && doors.text === false && viaDoors.pics.length === 3,
  `${viaDoors.pics.length} picture(s) on the page, text paste claimed ${doors.text}`,
)
await undo()
await undo()
const afterDoors = await model()
check(
  '...and each is one undo of its own',
  afterDoors.pics.length === 1 && afterDoors.strokes === placed.strokes,
  `${afterDoors.pics.length} picture(s), ${afterDoors.strokes} stroke(s)`,
)

/* ------------------------------ 3. it paints -------------------------------- */

const counts = await quadrants()
check(
  'the picture paints, quadrant by quadrant',
  !!counts && Object.values(counts).every((n) => n > 2000) && Math.max(...Object.values(counts)) / Math.min(...Object.values(counts)) < 2,
  counts ? `nw ${counts.nw}, ne ${counts.ne}, sw ${counts.sw}, se ${counts.se} px` : 'not found',
)
await cdp.shot('80-picture-placed')

/* --------------------------- 4. moving and shaping -------------------------- */

const v0 = await view()
await cdp.dragTo(
  at(v0, rect.x + rect.w / 2, rect.y + rect.h / 2),
  at(v0, rect.x + rect.w / 2 - 100, rect.y + rect.h / 2 - 60),
)
await settled()
const movedPic = (await model()).pics[0]
check(
  'dragging the picture moves it on the page',
  Math.abs(movedPic.points[0][0] - pic.points[0][0] + 100) < 3 && Math.abs(movedPic.points[0][1] - pic.points[0][1] + 60) < 3,
  `${(movedPic.points[0][0] - pic.points[0][0]).toFixed(0)}, ${(movedPic.points[0][1] - pic.points[0][1]).toFixed(0)} page units`,
)

const r1 = rectOf(movedPic)
const v1 = await view()
await cdp.dragTo(at(v1, r1.x + r1.w, r1.y + r1.h), at(v1, r1.x + r1.w + 90, r1.y + r1.h + 60))
await settled()
const sizedPic = (await model()).pics[0]
const r2 = rectOf(sizedPic)
check(
  'a corner grip resizes it',
  r2.w - r1.w > 60 && r2.h - r1.h > 40,
  `${r1.w.toFixed(0)}×${r1.h.toFixed(0)} → ${r2.w.toFixed(0)}×${r2.h.toFixed(0)} units`,
)

// the rotate stem floats 26 px above the box; swing it a quarter of the way round and let the
// 15° magnet take the edge — the picture turns about the box's centre, which is its own centre
const v2 = await view()
const cx = r2.x + r2.w / 2
const cy = r2.y + r2.h / 2
const stemY = r2.y - 6 / v2.scale - 26 / v2.scale
const stem = at(v2, cx, stemY)
const reach = cy - stemY
const target = [cx + reach * Math.cos((-75 * Math.PI) / 180), cy + reach * Math.sin((-75 * Math.PI) / 180)]
await cdp.dragTo(stem, at(v2, target[0], target[1]), 10)
await settled()
const turnedPic = (await model()).pics[0]
const turned = angleOf(turnedPic)
check('the stem turns it, and the magnet takes it to a whole 15°', Math.abs(turned - 15) < 1.5, `${turned.toFixed(2)}°`)
await cdp.shot('81-picture-placed-turned')

/* ------------------------------ 5. after a reload --------------------------- */

await cdp.send('Page.reload')
for (let i = 0; i < 40 && !(await cdp.eval(`!!document.querySelector('.page-view')`)); i++) await sleep(250)
await sleep(1200)
// the reload brings the notebook back in whatever view it was left in, so put the sheet back
// in front of the reader before aiming anything at it
await cdp.clickText('Fit to screen')
await sleep(700)
const back = await model()
const backCounts = await quadrants()
check(
  'a reload brings it back from its bytes',
  back.pics.length === 1 &&
    back.pics[0].points.every((p, i) => Math.abs(p[0] - turnedPic.points[i][0]) < 0.01 && Math.abs(p[1] - turnedPic.points[i][1]) < 0.01) &&
    !!backCounts &&
    Object.values(backCounts).every((n) => n > 500),
  backCounts
    ? `${Object.values(backCounts).reduce((a, b) => a + b, 0)} px painted, still turned ${angleOf(back.pics[0]).toFixed(1)}°`
    : 'nothing painted',
)

/* --------------------------- 6. the eraser, both ways ----------------------- */

const v4 = await view()
// the picture's centre is the midpoint of its top-right and bottom-left corners, whichever
// way it is turned
const bp = back.pics[0].points
const middle = at(v4, (bp[1][0] + bp[2][0]) / 2, (bp[1][1] + bp[2][1]) / 2)
const press = [(middle[0] - v4.left) / v4.scale, (middle[1] - v4.top) / v4.scale]
/** Is a point in the picture's own frame? (u along its top edge, v down its left edge.) */
const inside = (pic, x, y) => {
  const [a, b, c] = pic.points
  const ux = b[0] - a[0]
  const uy = b[1] - a[1]
  const vx = c[0] - a[0]
  const vy = c[1] - a[1]
  const det = ux * vy - uy * vx
  const dx = x - a[0]
  const dy = y - a[1]
  const u = (dx * vy - dy * vx) / det
  const v2 = (ux * dy - uy * dx) / det
  return u > 0.05 && u < 0.95 && v2 > 0.05 && v2 < 0.95
}
check('the eraser is aimed at the picture', inside(back.pics[0], press[0], press[1]), `press at ${press[0].toFixed(0)}, ${press[1].toFixed(0)} page units`)
await cdp.clickText('Eraser \\(E\\)')
await sleep(300)
await cdp.clickText('Erase only the part the eraser crosses')
await cdp.dragTo(middle, [middle[0] + 120, middle[1]], 6)
await settled()
const afterPartial = await model()
check(
  'the partial eraser rubs a picture out whole, it does not slice it',
  afterPartial.strokes === 0 && afterPartial.pics.length === 0,
  `${afterPartial.strokes} stroke(s), ${afterPartial.pics.length} picture(s) left`,
)
await undo()
const partialBack = await model()
const partialCounts = await quadrants()
check(
  '...and one undo brings it back exactly',
  partialBack.pics.length === 1 &&
    partialBack.pics[0].points.every((p, i) => Math.abs(p[0] - back.pics[0].points[i][0]) < 0.01) &&
    !!partialCounts &&
    !!backCounts &&
    Object.keys(backCounts).every((k) => Math.abs(backCounts[k] - partialCounts[k]) < 200),
  partialCounts ? `nw ${partialCounts.nw} px again (was ${backCounts?.nw})` : 'nothing painted',
)

await cdp.clickText('Erase whole strokes')
await sleep(300)
const erState = JSON.parse(
  await cdp.eval(
    `JSON.stringify({ tool: document.querySelector('.tool-btn.active')?.getAttribute('title') || '', mode: document.querySelector('.seg-btn.active')?.textContent || '' })`,
  ),
)
check('the rubber is in hand, set to whole strokes', /^Eraser/.test(erState.tool) && /Whole stroke/.test(erState.mode), `${erState.tool} / ${erState.mode}`)
await cdp.dragTo(middle, [middle[0] + 120, middle[1]], 6)
await settled()
const afterWhole = await model()
const wholeCounts = await quadrants()
check(
  'the whole-stroke rubber takes it away in one piece',
  afterWhole.strokes === 0 && !wholeCounts,
  `${afterWhole.strokes} stroke(s) left`,
)

await undo()
const undone = await quadrants()
check(
  'undo brings it back, pixel for pixel',
  !!undone && !!backCounts && Object.keys(backCounts).every((k) => Math.abs(backCounts[k] - undone[k]) < 200),
  undone ? `nw ${undone.nw} px again (was ${backCounts?.nw})` : 'nothing painted',
)

// the eraser is the reader's setting and the profile is shared between runs: put it back
await cdp.clickText('Erase whole strokes')

/* ------------------------------ 7. the export ------------------------------- */

// The export runs off the same modules the app does, but in its own graph: the bytes are
// fetched and decoded through the app's own loader, which is exactly what a fresh export does.
const exported = await cdp.eval(`(async () => {
  const img = await import('/src/ink/image.ts')
  const render = await import('/src/ink/render.ts')
  const m = JSON.parse(await (${MODEL}))
  const pic = m.pics[0]
  const stroke = {
    id: 'pic_export', tool: 'pen', color: '#1a1a1e', width: 1,
    points: pic.pointsRaw.map(([x, y]) => ({ x, y, w: 1 })),
    picture: { fileId: pic.fileId, naturalW: pic.naturalW, naturalH: pic.naturalH },
  }
  await img.ensurePictures([stroke])
  const blob = await render.exportPagePng('blank', [stroke], m.pageW, m.pageH, null, undefined, 1)
  if (!blob) return JSON.stringify({ error: 'no blob' })
  const bmp = await createImageBitmap(blob)
  const c = document.createElement('canvas')
  c.width = bmp.width
  c.height = bmp.height
  const ctx = c.getContext('2d')
  ctx.drawImage(bmp, 0, 0)
  const d = ctx.getImageData(0, 0, c.width, c.height).data
  const want = ${JSON.stringify(Object.entries(QUAD))}
  const out = {}
  for (const [name, [r, g, b]] of want) {
    let n = 0
    for (let i = 0; i < d.length; i += 4) if (d[i] === r && d[i + 1] === g && d[i + 2] === b) n++
    out[name] = n
  }
  return JSON.stringify({ size: [bmp.width, bmp.height], out })
})()`)
const exp = JSON.parse(exported)
check(
  'the export carries the picture',
  !exp.error && exp.out && Object.values(exp.out).every((n) => n > 10000),
  exp.error || `${exp.size[0]}×${exp.size[1]}: ${Object.entries(exp.out).map(([k, n]) => `${k} ${n}`).join(', ')}`,
)

/* ------------------------------ 8. the backup ------------------------------- */

// The bitmap is not in the page record, so the backup has to carry it on its own: this builds
// a real backup with the app's own writer, checks the picture is inside it with the app's own
// reader, restores it, and clears away the copies the probe made.
const keptFileId = (await model()).pics[0].fileId
const backup = await cdp.eval(`(async () => {
  const db = await import('/src/store/db.ts')
  const { buildBackup, restoreBackup } = await import('/src/store/backup.ts')
  const { readZip } = await import('/src/zip.ts')
  const kept = ${JSON.stringify(keptFileId)}

  const blob = await buildBackup()
  const entries = readZip(new Uint8Array(await blob.arrayBuffer()))
  const manifest = JSON.parse(new TextDecoder().decode(entries.find((e) => e.name === 'library.json').data))
  const packed = entries.find((e) => e.name === 'img/' + kept)

  const before = new Set((await db.listAllNotebooks()).map((n) => n.id))
  const res = await restoreBackup(new File([blob], 'backup.zip', { type: 'application/zip' }))
  const fresh = (await db.listAllNotebooks()).filter((n) => !before.has(n.id))

  let restored = null
  let record = null
  for (const nb of fresh) {
    for (const page of await db.getPages(nb)) {
      for (const s of page.strokes) {
        if (!s.picture) continue
        const rec = await db.getImage(s.picture.fileId)
        restored = { nb: nb.id, fileId: s.picture.fileId, corners: s.points.length }
        record = rec ? { bytes: rec.data.byteLength, nb: rec.notebookId, mime: rec.mime } : null
      }
    }
  }
  for (const nb of fresh) await db.deleteNotebook(nb.id)
  const images = await db.getAllImages()
  return JSON.stringify({
    blob: blob.size,
    packed: packed ? packed.data.byteLength : 0,
    named: (manifest.images || []).some((i) => i.fileId === kept),
    res,
    restored,
    record,
    copies: fresh.length,
    keptAlive: images.some((i) => i.id === kept),
    copyGone: restored ? !images.some((i) => i.id === restored.fileId) : false,
  })
})()`)
const bk = JSON.parse(backup)
check(
  'the backup carries the picture, byte for byte',
  bk.named === true && bk.packed === PIC_BYTES,
  `${bk.packed} packed of ${PIC_BYTES}, ${Math.round(bk.blob / 1024)} KB backup`,
)
check(
  'a restore brings it back under a fresh id, still whole',
  bk.res?.images >= 1 && !!bk.restored && bk.restored.fileId !== keptFileId && bk.restored.corners === 3 && bk.record?.bytes === PIC_BYTES,
  bk.restored ? `${bk.res.images} picture(s) restored, ${bk.record?.bytes} bytes, ${bk.restored.corners} corners` : 'nothing came back',
)
check(
  '...and the probe leaves neither copies nor stray files behind',
  bk.copies >= 1 && bk.copyGone === true && bk.keptAlive === true,
  `${bk.copies} restored notebook(s) cleared, original intact ${bk.keptAlive}`,
)

/* ---------------------------- 9. and the camera ----------------------------- */

// The third door the insert menu names. A headless browser has no camera, so the control is
// checked for what it is — a file input that asks the device to open the camera rather than the
// file list — and then a photo is put through it, which is the path a phone would take.

const cam = JSON.parse(
  await cdp.eval(`(() => {
    const i = document.querySelector('.image-cam-input')
    if (!i) return JSON.stringify({ missing: true })
    return JSON.stringify({
      capture: i.getAttribute('capture'),
      accept: i.getAttribute('accept') || '',
      type: i.type,
      hidden: getComputedStyle(i).display === 'none',
    })
  })()`),
)
check(
  'the insert menu can open the device camera',
  cam.missing !== true && cam.capture === 'environment' && /image/.test(cam.accept) && cam.type === 'file' && cam.hidden,
  cam.missing === true ? 'no camera input' : `capture=${cam.capture}, ${cam.accept}, hidden ${cam.hidden}`,
)

const beforeCam = await model()
const { root: camRoot } = await cdp.send('DOM.getDocument')
const { nodeId: camNode } = await cdp.send('DOM.querySelector', { nodeId: camRoot.nodeId, selector: '.image-cam-input' })
await cdp.send('DOM.setFileInputFiles', { files: [PIC], nodeId: camNode })
await sleep(1400)
await settled()
const afterCam = await model()
const camPic = afterCam.pics[afterCam.pics.length - 1]
check(
  'a photo out of the camera lands like any other, bytes and all',
  afterCam.pics.length === beforeCam.pics.length + 1 &&
    camPic?.naturalW === PIC_W &&
    afterCam.images.length === beforeCam.images.length + 1 &&
    afterCam.images.some((i) => i.id === camPic.fileId && i.bytes === PIC_BYTES),
  `${afterCam.pics.length} picture(s), ${afterCam.images.length} stored file(s)`,
)

/* ------------- 10. a duplicate takes its own copies of the pictures ------------- */

// Pictures are a notebook's own files, so a copy must not lean on the original's bytes: with the
// original cleared away, the copy's pages still have to paint. The duplicate is made through the
// library — the same menu a reader uses — and the copy is opened and read back.

const originalId = afterCam.nbId
const originalTitle = await cdp.eval(`(async () => {
  const db = await import('/src/store/db.ts')
  const nb = await db.getNotebook(${JSON.stringify(originalId)})
  return nb ? nb.title : ''
})()`)
await cdp.eval(`location.hash = '#/'`)
await sleep(1100)
const card = await cdp.box(
  `[...document.querySelectorAll('.nb-card')].find((c) => c.querySelector('.nb-title')?.textContent === ${JSON.stringify(originalTitle)})`,
)
const menu = await cdp.box(
  `[...document.querySelectorAll('.nb-card')].find((c) => c.querySelector('.nb-title')?.textContent === ${JSON.stringify(originalTitle)})?.querySelector('.nb-menu-wrap button')`,
)
if (menu) {
  await cdp.click(menu.x, menu.y)
  await sleep(400)
  await cdp.clickText('Duplicate')
}
const copyId = await (async () => {
  for (let i = 0; i < 30; i++) {
    const id = await cdp.eval(`(async () => {
      const db = await import('/src/store/db.ts')
      const nbs = await db.listAllNotebooks()
      const copy = nbs.find((n) => n.title === ${JSON.stringify(originalTitle + ' copy')} && n.id !== ${JSON.stringify(originalId)})
      return copy ? copy.id : ''
    })()`)
    if (id) return id
    await sleep(300)
  }
  return ''
})()
check('duplicating the notebook makes a copy', !!card && !!menu && !!copyId, copyId || 'no copy appeared')

await cdp.eval(`location.hash = '#/nb/' + ${JSON.stringify(copyId)}`)
for (let i = 0; i < 40 && !(await cdp.eval('!!document.querySelector(".page-view")')); i++) await sleep(200)
await sleep(900)
const copy = await model()
// each of the copy's pictures must stand on a record of its own — a fresh id, the same bytes —
// or the copy would keep frames that vanish the day the original is cleared out
const pairs = copy.pics.map((p, i) => ({
  own: copy.images.find((r) => r.id === p.fileId),
  from: afterCam.images.find((r) => r.id === afterCam.pics[i]?.fileId),
  distinct: !afterCam.pics.some((o) => o.fileId === p.fileId),
}))
check(
  'the copy stands on its own bytes, not the original’s',
  copy.nbId === copyId &&
    copy.pics.length === afterCam.pics.length &&
    pairs.every((p) => p.own && p.from && p.distinct && p.own.bytes === p.from.bytes),
  `${copy.pics.length} picture(s) on ${copy.images.length} file(s); byte-identical ${
    pairs.filter((p) => p.own && p.from && p.own.bytes === p.from.bytes).length
  }/${pairs.length}`,
)

// the copy has served its turn; the original notebook is the one the rest of the suite owns
await cdp.eval(`(async () => {
  const db = await import('/src/store/db.ts')
  await db.deleteNotebook(${JSON.stringify(copyId)})
})()`)
await cdp.eval(`location.hash = '#/nb/' + ${JSON.stringify(originalId)}`)
for (let i = 0; i < 40 && !(await cdp.eval('!!document.querySelector(".page-view")')); i++) await sleep(200)
await sleep(800)

check('no runtime errors', cdp.errors.length === 0, cdp.errors.slice(0, 2).join(' | '))

/* ------------------------------ 11. cleaning up ----------------------------- */

const madeId = await cdp.eval(`location.hash.replace('#/nb/', '')`)
const cleaned = await cdp.eval(`(async () => {
  const db = await import('/src/store/db.ts')
  await db.deleteNotebook(${JSON.stringify(madeId)})
  return true
})()`)
await sleep(600)
const left = await cdp.eval(`(async () => {
  const handle = await new Promise((res) => { const r = indexedDB.open('inknote'); r.onsuccess = () => res(r.result) })
  const nbs = await new Promise((res) => { const r = handle.transaction('notebooks','readonly').objectStore('notebooks').getAll(); r.onsuccess = () => res(r.result) })
  const pages = await new Promise((res) => { const r = handle.transaction('pages','readonly').objectStore('pages').getAll(); r.onsuccess = () => res(r.result) })
  const images = await new Promise((res) => { const r = handle.transaction('images','readonly').objectStore('images').getAll(); r.onsuccess = () => res(r.result) })
  const id = ${JSON.stringify(madeId)}
  return JSON.stringify({
    notebook: nbs.some((n) => n.id === id),
    pages: pages.filter((p) => p.notebookId === id).length,
    images: images.filter((i) => i.notebookId === id).length,
  })
})()`)
const rest = JSON.parse(left)
check(
  'deleting the notebook takes its pictures with it',
  cleaned === true && rest.notebook === false && rest.pages === 0 && rest.images === 0,
  `${rest.pages} page(s), ${rest.images} picture(s) left`,
)

const good = results.filter(Boolean).length
console.log(`\nsummary: ${good}/${results.length} passed`)
await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {})
process.exit(good === results.length ? 0 : 1)
