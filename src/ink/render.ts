import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist'
import type { Point, Stroke, TemplateId } from '../types'
import { DEFAULT_PAPER_COLOR, isDarkPaper } from '../paper'
import { decimate, smoothPoints, taperEnds, smoothPointsCatmullRom, liveStrokeGeometryCatmullRom } from './smooth'
import { NIB_PROFILES, PEN_WIDTH_SCALE } from './nib'
import { drawTextStroke } from './text'
import { drawPictureStroke } from './image'
import type { PaintSurface, StrokePolygon } from './surface'

export const PAGE_W = 794 // A4 @ 96dpi
export const PAGE_H = 1123

export { PEN_WIDTH_SCALE }

const LINE_COLOR = '#d9dde9'
const GRID_COLOR = '#e3e6ef'
const DOT_COLOR = '#c7cddc'
/** Template ink for dark papers: the same rules in light strokes, so lines stay visible. */
const LINE_COLOR_DARK = 'rgba(255, 255, 255, 0.22)'
const GRID_COLOR_DARK = 'rgba(255, 255, 255, 0.15)'
const DOT_COLOR_DARK = 'rgba(255, 255, 255, 0.34)'
const TEMPLATE_GAP = 32

export function paintTemplate(
  ctx: PaintSurface,
  w: number,
  h: number,
  template: TemplateId,
  color?: string,
): void {
  ctx.save()
  const fill = color || DEFAULT_PAPER_COLOR
  const dark = isDarkPaper(fill)
  ctx.fillStyle = fill
  ctx.fillRect(0, 0, w, h)

  const m = TEMPLATE_GAP
  if (template === 'lined') {
    ctx.strokeStyle = dark ? LINE_COLOR_DARK : LINE_COLOR
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let y = m * 2; y <= h - m; y += TEMPLATE_GAP) {
      ctx.moveTo(m, y + 0.5)
      ctx.lineTo(w - m, y + 0.5)
    }
    ctx.stroke()
  } else if (template === 'grid') {
    ctx.strokeStyle = dark ? GRID_COLOR_DARK : GRID_COLOR
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let x = m; x <= w - m; x += TEMPLATE_GAP) {
      ctx.moveTo(x + 0.5, m)
      ctx.lineTo(x + 0.5, h - m)
    }
    for (let y = m; y <= h - m; y += TEMPLATE_GAP) {
      ctx.moveTo(m, y + 0.5)
      ctx.lineTo(w - m, y + 0.5)
    }
    ctx.stroke()
  } else if (template === 'dotted') {
    ctx.fillStyle = dark ? DOT_COLOR_DARK : DOT_COLOR
    for (let x = m; x <= w - m; x += TEMPLATE_GAP) {
      for (let y = m; y <= h - m; y += TEMPLATE_GAP) {
        ctx.beginPath()
        ctx.arc(x, y, 1.7, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  } else if (template === 'cornell') {
    // Cornell notes: a title band across the head of the sheet, a cue column down the left of
    // the notes area and a summary band along the foot, all ruled in the paper's own ink.
    ctx.strokeStyle = dark ? LINE_COLOR_DARK : LINE_COLOR
    ctx.lineWidth = 1
    const headY = Math.round(m * 3.6)
    const sumY = Math.round(h - m * 4)
    const cueX = Math.round(m + (w - 2 * m) * 0.3)
    ctx.beginPath()
    ctx.moveTo(m, headY + 0.5)
    ctx.lineTo(w - m, headY + 0.5)
    ctx.moveTo(m, sumY + 0.5)
    ctx.lineTo(w - m, sumY + 0.5)
    ctx.moveTo(cueX + 0.5, headY)
    ctx.lineTo(cueX + 0.5, sumY)
    for (let y = headY + TEMPLATE_GAP; y <= sumY - TEMPLATE_GAP; y += TEMPLATE_GAP) {
      ctx.moveTo(m, y + 0.5)
      ctx.lineTo(w - m, y + 0.5)
    }
    for (let y = sumY + TEMPLATE_GAP; y <= h - m - TEMPLATE_GAP; y += TEMPLATE_GAP) {
      ctx.moveTo(m, y + 0.5)
      ctx.lineTo(w - m, y + 0.5)
    }
    ctx.stroke()
  } else if (template === 'staves') {
    // Music: staves of five lines, one system every 88 units — a page of manuscript paper.
    ctx.strokeStyle = dark ? LINE_COLOR_DARK : LINE_COLOR
    ctx.lineWidth = 1
    const staff = 9
    ctx.beginPath()
    for (let y = m * 2; y + staff * 4 <= h - m - TEMPLATE_GAP; y += 88) {
      for (let i = 0; i < 5; i++) {
        ctx.moveTo(m, y + i * staff + 0.5)
        ctx.lineTo(w - m, y + i * staff + 0.5)
      }
    }
    ctx.stroke()
  } else if (template === 'weekly') {
    // A week across the sheet: seven columns under a band of day names, each one ruled for
    // writing, so a week of appointments fits on one page.
    ctx.strokeStyle = dark ? LINE_COLOR_DARK : LINE_COLOR
    ctx.lineWidth = 1
    const band = Math.round(m * 3.2)
    const colW = (w - 2 * m) / 7
    ctx.beginPath()
    for (let i = 0; i <= 7; i++) {
      const x = Math.round(m + i * colW)
      ctx.moveTo(x + 0.5, m)
      ctx.lineTo(x + 0.5, h - m)
    }
    ctx.moveTo(m, m + 0.5)
    ctx.lineTo(w - m, m + 0.5)
    ctx.moveTo(m, band + 0.5)
    ctx.lineTo(w - m, band + 0.5)
    for (let y = band + TEMPLATE_GAP; y <= h - m - TEMPLATE_GAP; y += TEMPLATE_GAP) {
      ctx.moveTo(m, y + 0.5)
      ctx.lineTo(w - m, y + 0.5)
    }
    ctx.stroke()
    ctx.fillStyle = dark ? LINE_COLOR_DARK : LINE_COLOR
    ctx.font = `600 ${Math.max(8, Math.round(band * 0.32))}px system-ui, -apple-system, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    for (let i = 0; i < 7; i++) ctx.fillText(days[i], m + (i + 0.5) * colW, (m + band) / 2 + 1)
    ctx.textAlign = 'start'
    ctx.textBaseline = 'alphabetic'
  } else if (template === 'isometric') {
    // Isometric paper: two families of 30° lines crossing in diamonds, the grid an engineer
    // sketches a solid on. Clipped to the margin, so the sheet keeps a clean edge.
    ctx.strokeStyle = dark ? GRID_COLOR_DARK : GRID_COLOR
    ctx.lineWidth = 1
    const step = 28
    const run = (h - 2 * m) / Math.tan(Math.PI / 6)
    ctx.save()
    ctx.beginPath()
    ctx.rect(m, m, w - 2 * m, h - 2 * m)
    ctx.clip()
    ctx.beginPath()
    for (let x = m - run; x <= w - m; x += step) {
      ctx.moveTo(x + 0.5, m)
      ctx.lineTo(x + run + 0.5, h - m)
    }
    for (let x = m; x <= w - m + run; x += step) {
      ctx.moveTo(x + 0.5, m)
      ctx.lineTo(x - run + 0.5, h - m)
    }
    ctx.stroke()
    ctx.restore()
  }
  ctx.restore()
}

/** Smooth trace through points using midpoint quadratic curves. */
export function traceMidpointPath(ctx: PaintSurface, pts: Point[]): void {
  ctx.beginPath()
  if (pts.length === 1) {
    ctx.moveTo(pts[0].x, pts[0].y)
    ctx.lineTo(pts[0].x + 0.01, pts[0].y)
    return
  }
  ctx.moveTo(pts[0].x, pts[0].y)
  if (pts.length === 2) {
    ctx.lineTo(pts[1].x, pts[1].y)
    return
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i].x + pts[i + 1].x) / 2
    const my = (pts[i].y + pts[i + 1].y) / 2
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my)
  }
  const last = pts[pts.length - 1]
  ctx.lineTo(last.x, last.y)
}

/** Where two offset edges meet: the corner point of a miter join. */
function meetPoint(
  ax: number,
  ay: number,
  adx: number,
  ady: number,
  bx: number,
  by: number,
  bdx: number,
  bdy: number,
): { x: number; y: number } | null {
  const den = adx * bdy - ady * bdx
  if (Math.abs(den) < 1e-6) return null // parallel: there is no corner to meet at
  const t = ((bx - ax) * bdy - (by - ay) * bdx) / den
  const x = ax + adx * t
  const y = ay + ady * t
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null
}

/** How far a miter may reach past its vertex before the join is rounded instead. */
const MITER_LIMIT = 3

/**
 * Variable-width outline for pen strokes: the ribbon's two edges as one closed loop, and the
 * round caps and corner discs that finish it.
 *
 * The geometry is the ink, so it is written down once and painted twice — the canvas fills it
 * as a `Path2D`, the exported PDF writes it out as a vector path. Both see the same shape.
 */
export function penPolygon(pts: Point[], baseWidth: number, opts: { sharp?: boolean } = {}): StrokePolygon {
  const n = pts.length
  if (n === 0) return { outline: [], caps: [] }
  if (n === 1) {
    const r = (baseWidth * pts[0].w) / 2
    return { outline: [], caps: [{ x: pts[0].x, y: pts[0].y, r: Math.max(r, 0.4) }] }
  }
  const half: number[] = []
  for (let i = 0; i < n; i++) half.push((baseWidth * pts[i].w) / 2)

  const dir: { x: number; y: number }[] = []
  for (let i = 0; i < n; i++) {
    const prev = pts[Math.max(0, i - 1)]
    const next = pts[Math.min(n - 1, i + 1)]
    let dx = next.x - prev.x
    let dy = next.y - prev.y
    const len = Math.hypot(dx, dy) || 1
    dir.push({ x: dx / len, y: dy / len })
  }

  const left: { x: number; y: number }[] = []
  const right: { x: number; y: number }[] = []
  const stamps: number[] = []
  for (let i = 0; i < n; i++) {
    const p = pts[i]
    const hw = half[i]
    const d = dir[i]
    let l = { x: p.x - d.y * hw, y: p.y + d.x * hw }
    let r = { x: p.x + d.y * hw, y: p.y - d.x * hw }
    if (i > 0 && i < n - 1 && hw >= 0.9) {
      const dp = dir[i - 1]
      const dot = dp.x * d.x + dp.y * d.y
      if (dot < 0.92) {
        // The offset outline cuts the outer corner of a real turn. Handwriting wants that
        // covered by a disc, which makes the filled shape the exact swept envelope ("v",
        // "w" and "z" are where the notch used to show). A dragged shape instead wants the
        // corner the two edges meet at, so its sides stay straight all the way out.
        let mitered = false
        if (opts.sharp) {
          const prev = pts[i - 1]
          const l1 = { x: prev.x - dp.y * hw, y: prev.y + dp.x * hw }
          const r1 = { x: prev.x + dp.y * hw, y: prev.y - dp.x * hw }
          const lm = meetPoint(l1.x, l1.y, dp.x, dp.y, l.x, l.y, d.x, d.y)
          const rm = meetPoint(r1.x, r1.y, dp.x, dp.y, r.x, r.y, d.x, d.y)
          if (
            lm &&
            rm &&
            Math.hypot(lm.x - p.x, lm.y - p.y) <= MITER_LIMIT * hw &&
            Math.hypot(rm.x - p.x, rm.y - p.y) <= MITER_LIMIT * hw
          ) {
            l = lm
            r = rm
            mitered = true
          }
        }
        if (!mitered) stamps.push(i)
      }
    }
    left.push(l)
    right.push(r)
  }

  /*
   * Round caps. The caps must wind the *same* way as the outline above: with the nonzero
   * fill rule an opposite winding cancels where a cap overlaps the ribbon, which punches a
   * translucent notch into the start and end of every stroke (and into sharp corners).
   */
  const e = n - 1
  const caps = [
    { x: pts[0].x, y: pts[0].y, r: Math.max(half[0], 0.4) },
    { x: pts[e].x, y: pts[e].y, r: Math.max(half[e], 0.4) },
  ]
  for (const i of stamps) caps.push({ x: pts[i].x, y: pts[i].y, r: half[i] })

  // the ribbon: one edge out, the other back, closed
  const outline: { x: number; y: number }[] = []
  for (let i = 0; i < n; i++) outline.push(left[i])
  for (let i = n - 1; i >= 0; i--) outline.push(right[i])
  return { outline, caps }
}

/**
 * The same shape as a canvas path: the ribbon as one closed loop, the caps and corner discs
 * as circles laid over it.
 */
export function polygonPath(p: StrokePolygon): Path2D {
  const path = new Path2D()
  const o = p.outline
  if (o.length) {
    path.moveTo(o[0].x, o[0].y)
    for (let i = 1; i < o.length; i++) path.lineTo(o[i].x, o[i].y)
    path.closePath()
  }
  for (const c of p.caps) {
    path.moveTo(c.x + c.r, c.y)
    path.arc(c.x, c.y, c.r, 0, Math.PI * 2, true)
  }
  return path
}

/** How strongly the highlighter lays down its ink — the same number on the page and in the PDF. */
export const HIGHLIGHTER_ALPHA = 0.4

export function drawStroke(
  ctx: CanvasRenderingContext2D,
  s: Stroke,
  geometry?: Point[],
  opts?: { lowRes?: boolean },
): void {
  if (s.picture) {
    drawPictureStroke(ctx, s, opts?.lowRes)
    return
  }
  if (s.text) {
    drawTextStroke(ctx, s)
    return
  }
  if (!s.points.length) return
  if (s.tool === 'highlighter') {
    const pts = geometry ?? strokeGeometry(s)
    ctx.save()
    ctx.globalCompositeOperation = 'multiply'
    ctx.globalAlpha = HIGHLIGHTER_ALPHA
    ctx.strokeStyle = s.color
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.lineWidth = s.width
    traceMidpointPath(ctx, pts)
    ctx.stroke()
    ctx.restore()
    return
  }
  const nib = NIB_PROFILES[s.pen ?? 'ballpoint']
  const pts = geometry ?? strokeGeometry(s)
  const path = polygonPath(penPolygon(pts, s.width * nib.scale, { sharp: !!s.shape }))
  const ink = nib.ink
  ctx.save()
  ctx.fillStyle = s.color
  // the halo goes under the body — a brush soaks into the paper around the line
  if (ink.halo && supportsFilter(ctx)) {
    ctx.filter = `blur(${ink.halo.blur}px)`
    ctx.globalAlpha = ink.halo.alpha
    ctx.fill(path)
    ctx.filter = 'none'
  }
  ctx.globalAlpha = ink.alpha
  ctx.fill(path)
  // the wet edge goes over it: the same line again, blurred, so the ink sits on the page
  if (ink.bleed && supportsFilter(ctx)) {
    ctx.filter = `blur(${ink.bleed.blur}px)`
    ctx.globalAlpha = ink.bleed.alpha
    ctx.fill(path)
    ctx.filter = 'none'
  }
  if (ink.grain) {
    const grain = grainPattern(ctx)
    if (grain) {
      // graphite speckle, clipped to the ink we just drew
      ctx.globalCompositeOperation = 'source-atop'
      ctx.globalAlpha = ink.grain
      ctx.fillStyle = grain
      ctx.fill(path)
    }
  }
  ctx.restore()
}

/**
 * A chisel tip: the line is widest across the tip and thins towards a hairline along it,
 * which is what a calligraphy nib does. Travel direction is read over a window of samples and
 * the result is smoothed, so the swell runs along the stroke instead of stepping sample by
 * sample.
 */
function chiselWidths(pts: Point[], angle: number, contrast: number): Point[] {
  const n = pts.length
  const f: number[] = []
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 2)]
    const b = pts[Math.min(n - 1, i + 2)]
    const travel = Math.atan2(b.y - a.y, b.x - a.x)
    f.push(1 - contrast * (1 - Math.abs(Math.sin(travel - angle))))
  }
  return pts.map((p, i) => {
    const prev = f[Math.max(0, i - 1)]
    const next = f[Math.min(n - 1, i + 1)]
    return { ...p, w: (p.w * (prev + 2 * f[i] + next)) / 4 }
  })
}

/** Smoothed geometry for a stroke, cached per stroke object (strokes are immutable). */
const geometryCache = new WeakMap<Stroke, Point[]>()

export function strokeGeometry(s: Stroke): Point[] {
  const cached = geometryCache.get(s)
  if (cached) return cached
  let pts: Point[]
  if (s.shape) {
    // A dragged shape is exact geometry: smoothing it is exactly what rounded the corners
    // the Shape tool exists to draw. Its corners are already the whole point of it.
    pts = decimate(s.points)
  } else {
    // Use Catmull-Rom for pen strokes, convolution for highlighter (softer)
    // BUT: skip smoothing if points are from PenPath (already smooth)
    if (s.tool === 'pen') {
      const decimated = decimate(s.points)
      if (s.fromPenPath) {
        // Points already smooth from PenPath - use as-is (only decimate)
        pts = decimated
      } else {
        // Legacy raw points - apply Catmull-Rom smoothing
        pts = smoothPointsCatmullRom(decimated)
      }
    } else {
      pts = smoothPoints(decimate(s.points))
    }
    const nib = s.tool === 'pen' ? NIB_PROFILES[s.pen ?? 'ballpoint'] : null
    if (nib?.chisel) pts = chiselWidths(pts, nib.chisel.angle, nib.chisel.contrast)
    if (nib?.taper) pts = taperEnds(pts, nib.taper[0], nib.taper[1])
  }
  geometryCache.set(s, pts)
  return pts
}

/**
 * Geometry for the stroke that is still being written: exactly the geometry it will be
 * committed with — same decimation, same smoothing, same chisel response — minus the taper,
 * which needs a finished stroke to measure itself against.
 *
 * There is deliberately no held-back tail. The position kernel is centred (so it adds no lag of
 * its own) and it pins its endpoint to the sample that has just arrived (so the ink reaches the
 * pen); holding the last samples back, as this used to, left a couple of samples of daylight
 * between nib and ink, which reads as the line dragging behind the hand. Everything but the
 * point behind the tip is settled within two samples, and the tip itself is already final, so
 * what is painted stays put.
 */
export function liveStrokeGeometry(s: Stroke): Point[] {
  // shapes are exact geometry: the drag's two corners
  if (s.shape) return decimate(s.points)
  // Use Catmull-Rom for pen strokes
  if (s.tool === 'pen') {
    return liveStrokeGeometryCatmullRom(decimate(s.points))
  }
  // highlighter case (only other valid tool for strokes)
  const pts = smoothPoints(decimate(s.points))
  return pts
}

/**
 * The exact geometry a stroke is rendered from: smoothed width-modulated points plus the
 * effective base width for the chosen nib. Tests and hit-testing can use this instead of
 * duplicating the renderer's rules.
 */
export function strokeRenderGeometry(s: Stroke): { points: Point[]; width: number } {
  const type = s.pen ?? 'ballpoint'
  const width = s.tool === 'highlighter' ? s.width : s.width * PEN_WIDTH_SCALE[type]
  return { points: strokeGeometry(s), width }
}

function supportsFilter(ctx: CanvasRenderingContext2D): boolean {
  // `filter` is unsupported in a few older engines; setting it is a silent no-op there
  return typeof (ctx as { filter?: unknown }).filter === 'string'
}

let grainSource: HTMLCanvasElement | null = null
const grainPatterns = new WeakMap<CanvasRenderingContext2D, CanvasPattern | null>()

/** Repeating noise used for the pencil profile. */
function grainPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  const cached = grainPatterns.get(ctx)
  if (cached !== undefined) return cached
  if (!grainSource) {
    const size = 96
    grainSource = document.createElement('canvas')
    grainSource.width = size
    grainSource.height = size
    const g = grainSource.getContext('2d')
    if (!g) return null
    const img = g.createImageData(size, size)
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() < 0.5 ? 255 : 150
      img.data[i] = v
      img.data[i + 1] = v
      img.data[i + 2] = v
      img.data[i + 3] = Math.random() * 200
    }
    g.putImageData(img, 0, 0)
  }
  const pattern = grainSource ? ctx.createPattern(grainSource, 'repeat') : null
  grainPatterns.set(ctx, pattern)
  return pattern
}

export function drawStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: Stroke[],
  opts?: { lowRes?: boolean },
): void {
  for (const s of strokes) drawStroke(ctx, s, undefined, opts)
}

/** Draws template + optional PDF page. Assumes ctx is set to identity. */
/**
 * Rasterised PDF pages, keyed by the document they came from, the page, and the pixel size
 * they were drawn at. A page turn then blits a finished raster instead of waiting for pdf.js,
 * and the pages either side of the reader are warmed ahead of time (`rasterizePage` prefetch
 * in `PageView`). Oldest entries are evicted first, so a zoom change just misses and refills.
 */
const pdfRasters = new Map<string, HTMLCanvasElement>()
const PDF_RASTER_LIMIT = 6

/**
 * The page manager's thumbnails rasterise the same PDF pages, but at a fifteenth of the size.
 * They keep their own cache, because sharing this one would either evict the page being read
 * (the panel renders every thumbnail at once) or re-render a thumbnail each time the panel
 * opens. Thumbnails are tiny — a page at 0.12 scale is about 8 kB of pixels — so the limit is
 * generous. Oldest entries are evicted first, and an entry is refreshed on every hit, exactly
 * like the page-sized cache.
 */
const pdfThumbRasters = new Map<string, HTMLCanvasElement>()
const PDF_THUMB_LIMIT = 96

/** Which cache a raster belongs in: the reader's (`page`) or the page manager's (`thumb`). */
export type PdfRasterRole = 'page' | 'thumb'

function rasterStore(role: PdfRasterRole): { map: Map<string, HTMLCanvasElement>; limit: number } {
  return role === 'thumb'
    ? { map: pdfThumbRasters, limit: PDF_THUMB_LIMIT }
    : { map: pdfRasters, limit: PDF_RASTER_LIMIT }
}

/* Dev only (stripped from the build): the end-to-end suites check that the pages either
   side of the reader are warmed, and a fresh `import()` of this module gets its own copy
   of the cache, so the handle has to come from here. */
if (import.meta.env.DEV) {
  ;(globalThis as { __inknoteRasters?: Map<string, HTMLCanvasElement> }).__inknoteRasters = pdfRasters
}

/**
 * The key of one rasterised page. The document is part of it: two notebooks can hold PDFs of
 * the same page size — two A4 documents, or a notebook next to its own export — and a page must
 * never be painted from another document's raster (a restored copy would show the wrong page).
 * pdf.js fingerprints the file's bytes, so identical documents still share one raster; the
 * WeakMap is the belt to that braces, so two documents can never collide on one key.
 */
const pdfIds = new WeakMap<object, number>()
let pdfIdSeq = 0

export function pdfRasterKey(
  pdf: PDFDocumentProxy,
  pdfPageIndex: number,
  w: number,
  h: number,
  scale: number,
  /** the page's turn in the rail, degrees clockwise: a turned page must never reuse the upright raster */
  rotation = 0,
): string {
  let doc = pdf.fingerprints?.[0]
  if (!doc) {
    let id = pdfIds.get(pdf)
    if (id === undefined) {
      id = ++pdfIdSeq
      pdfIds.set(pdf, id)
    }
    doc = `doc${id}`
  }
  const turn = (((rotation % 360) + 360) % 360)
  return `${doc}:${pdfPageIndex}${turn ? `:t${turn}` : ''}@${Math.round(w * scale)}x${Math.round(h * scale)}`
}

/** A cached raster, refreshed in the eviction queue so the pages in use stay resident. */
export function cachedPdfRaster(key: string, role: PdfRasterRole = 'page'): HTMLCanvasElement | null {
  const { map } = rasterStore(role)
  const hit = map.get(key)
  if (!hit) return null
  map.delete(key)
  map.set(key, hit)
  return hit
}

/** Rasterise one PDF page offscreen (pdf.js paints the page's own background). */
export async function rasterizePage(
  pdf: PDFDocumentProxy,
  pdfPageIndex: number,
  w: number,
  h: number,
  scale: number,
  role: PdfRasterRole = 'page',
  /** the page's turn in the rail, degrees clockwise (the sheet is `w × h` as shown) */
  rotation = 0,
): Promise<HTMLCanvasElement | null> {
  // The page manager mounts every page at once: rasterising a hundred-page document must not
  // become a hundred concurrent pdf.js renders, so thumbnails go through a single queue.
  if (role === 'thumb') return enqueueThumb(() => rasterizeNow(pdf, pdfPageIndex, w, h, scale, role, rotation))
  return rasterizeNow(pdf, pdfPageIndex, w, h, scale, role, rotation)
}

let thumbQueue: Promise<unknown> = Promise.resolve()

function enqueueThumb<T>(job: () => Promise<T>): Promise<T> {
  const run = thumbQueue.then(job, job)
  thumbQueue = run.catch(() => undefined)
  return run
}

async function rasterizeNow(
  pdf: PDFDocumentProxy,
  pdfPageIndex: number,
  w: number,
  h: number,
  scale: number,
  role: PdfRasterRole,
  rotation: number,
): Promise<HTMLCanvasElement | null> {
  const key = pdfRasterKey(pdf, pdfPageIndex, w, h, scale, rotation)
  const { map, limit } = rasterStore(role)
  const hit = cachedPdfRaster(key, role)
  if (hit) return hit
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  try {
    const page = await pdf.getPage(pdfPageIndex + 1)
    // the document's own rotation and the reader's turn compose; `w × h` is the sheet as shown
    const rot = ((((page.rotate || 0) + rotation) % 360) + 360) % 360
    const vp1 = page.getViewport({ scale: 1, rotation: rot })
    const vp = page.getViewport({ scale: (w / vp1.width) * scale, rotation: rot })
    await renderInto(ctx, page, vp)
  } catch {
    return null // a page pdf.js refuses to render: the template stays visible
  }
  map.set(key, canvas)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return canvas
}

export async function paintPageBackground(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  scale: number,
  template: TemplateId,
  pdf: PDFDocumentProxy | null,
  pdfPageIndex: number | undefined,
  color?: string,
  role: PdfRasterRole = 'page',
  /** the page's turn in the rail, degrees clockwise */
  rotation = 0,
): Promise<void> {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, w * scale, h * scale)
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  paintTemplate(ctx, w, h, template, color)
  if (pdf && pdfPageIndex !== undefined) {
    // always through the offscreen raster: cached ones cost a blit, fresh ones are kept
    const raster = await rasterizePage(pdf, pdfPageIndex, w, h, scale, role, rotation)
    if (!raster) return
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.drawImage(raster, 0, 0)
  }
}

/**
 * pdf.js refuses to run two renders on one canvas at a time (zoom and page changes
 * fire faster than a page rasterises), so renders are serialised per canvas: the
 * in-flight render is cancelled and awaited before the next one starts.
 */
const activeRenders = new WeakMap<CanvasRenderingContext2D, RenderTask>()

/**
 * Rasterise a block of a PDF page at the display's own resolution, for the reader's detail pass.
 * Only the block is rendered — a screenful, not a page — so a page at 10 device px per unit costs
 * a few megapixels instead of ninety. The one block a reader is looking at is kept: panning inside
 * it re-uses the raster, and a re-cut evicts it rather than growing without bound.
 */
const pdfBlockRasters = new Map<string, HTMLCanvasElement>()
const PDF_BLOCK_LIMIT = 1
/** The block render in flight: a newer one cancels it rather than racing it. */
let lastBlockRender: RenderTask | null = null

export async function rasterizeBlock(
  pdf: PDFDocumentProxy,
  pdfPageIndex: number,
  w: number,
  h: number,
  x: number,
  y: number,
  bw: number,
  bh: number,
  scale: number,
  /** the page's turn in the rail, degrees clockwise (x/y are in the turned frame) */
  rotation = 0,
): Promise<HTMLCanvasElement | null> {
  const key = `${pdfRasterKey(pdf, pdfPageIndex, w, h, scale, rotation)}#${x},${y},${bw},${bh}`
  const hit = pdfBlockRasters.get(key)
  if (hit) return hit
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bw * scale))
  canvas.height = Math.max(1, Math.round(bh * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  try {
    const page = await pdf.getPage(pdfPageIndex + 1)
    const rot = ((((page.rotate || 0) + rotation) % 360) + 360) % 360
    const vp1 = page.getViewport({ scale: 1, rotation: rot })
    const vp = page.getViewport({ scale: (w / vp1.width) * scale, rotation: rot })
    // pdf.js applies this transform to canvas pixels, after the viewport. The viewport puts the
    // page's top-left at the canvas origin, so the block's origin is a plain `x, y * scale` shift
    // (both in page units); the rest of the page falls off the edge.
    lastBlockRender?.cancel()
    const task = page.render({
      canvasContext: ctx,
      canvas,
      viewport: vp,
      transform: [1, 0, 0, 1, -x * scale, -y * scale],
    })
    lastBlockRender = task
    await task.promise
  } catch {
    return null
  }
  pdfBlockRasters.set(key, canvas)
  while (pdfBlockRasters.size > PDF_BLOCK_LIMIT) {
    const oldest = pdfBlockRasters.keys().next().value
    if (oldest === undefined) break
    pdfBlockRasters.delete(oldest)
  }
  return canvas
}

/** The page raster already in memory for this page and scale, if any (no rendering). */
export function peekPageRaster(
  pdf: PDFDocumentProxy,
  pdfPageIndex: number,
  w: number,
  h: number,
  scale: number,
  rotation = 0,
): HTMLCanvasElement | null {
  return cachedPdfRaster(pdfRasterKey(pdf, pdfPageIndex, w, h, scale, rotation))
}

async function renderInto(
  ctx: CanvasRenderingContext2D,
  page: PDFPageProxy,
  viewport: PageViewport,
): Promise<void> {
  const previous = activeRenders.get(ctx)
  if (previous) {
    previous.cancel()
    try {
      await previous.promise
    } catch {
      /* superseded render aborted — expected */
    }
  }
  const task = page.render({ canvasContext: ctx, canvas: ctx.canvas, viewport })
  activeRenders.set(ctx, task)
  try {
    await task.promise
  } catch (err) {
    if (!(err instanceof Error && err.name === 'RenderingCancelledException')) throw err
  } finally {
    if (activeRenders.get(ctx) === task) activeRenders.delete(ctx)
  }
}

export async function exportPagePng(
  template: TemplateId,
  strokes: Stroke[],
  w: number,
  h: number,
  pdf: PDFDocumentProxy | null,
  pdfPageIndex: number | undefined,
  scale = 2,
  color?: string,
  /** the page's turn in the rail, degrees clockwise */
  rotation = 0,
): Promise<Blob | null> {
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  await paintPageBackground(ctx, w, h, scale, template, pdf, pdfPageIndex, color, 'page', rotation)
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  drawStrokes(ctx, strokes)
  return await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
}

/**
 * The finished page as raw RGB, for the PDF export: the same painting an export PNG does
 * (template or PDF page, then the ink), flattened onto white because a page in a PDF has no
 * transparency. One page at a time — the caller writes it out and lets it go.
 */
export async function renderPageRgb(
  template: TemplateId,
  strokes: Stroke[],
  w: number,
  h: number,
  pdf: PDFDocumentProxy | null,
  pdfPageIndex: number | undefined,
  scale = 2,
  color?: string,
  /** the page's turn in the rail, degrees clockwise */
  rotation = 0,
): Promise<{ width: number; height: number; rgb: Uint8Array } | null> {
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  await paintPageBackground(ctx, w, h, scale, template, pdf, pdfPageIndex, color, 'page', rotation)
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  drawStrokes(ctx, strokes)
  return flattenToWhite(canvas)
}

/**
 * The paper and the document behind it, as raw RGB: the background of a page, without the ink
 * on it. The exported PDF carries a document's own page this way and draws the ink over it as
 * vectors, so the handwriting stays sharp on top of the scan.
 */
export async function backgroundRgb(
  w: number,
  h: number,
  template: TemplateId,
  pdf: PDFDocumentProxy | null,
  pdfPageIndex: number | undefined,
  scale = 2,
  color?: string,
  /** the page's turn in the rail, degrees clockwise */
  rotation = 0,
): Promise<{ width: number; height: number; rgb: Uint8Array } | null> {
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  await paintPageBackground(ctx, w, h, scale, template, pdf, pdfPageIndex, color, 'page', rotation)
  return flattenToWhite(canvas)
}

/** A canvas as raw RGB, flattened onto white: a page in a PDF has no transparency. */
function flattenToWhite(canvas: HTMLCanvasElement): { width: number; height: number; rgb: Uint8Array } {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return { width: canvas.width, height: canvas.height, rgb: new Uint8Array(canvas.width * canvas.height * 3) }
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const rgb = new Uint8Array(canvas.width * canvas.height * 3)
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    const a = data[i + 3] / 255
    const keep = 255 * (1 - a)
    rgb[j] = data[i] * a + keep
    rgb[j + 1] = data[i + 1] * a + keep
    rgb[j + 2] = data[i + 2] * a + keep
  }
  return { width: canvas.width, height: canvas.height, rgb }
}
