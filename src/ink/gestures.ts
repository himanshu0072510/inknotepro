import type { Point, Stroke } from '../types'
import type { Bounds } from './util'
import { strokeBounds, strokesBounds, uid } from './util'
import { ellipsePoints, rectPoints, sharpPolygon, trianglePoints } from './shapes'

export interface GestureSettings {
  scribble: boolean
  circleLasso: boolean
  straighten: boolean
  /** Two-finger tap undoes, three-finger tap redoes (a tablet has no keyboard). */
  tapUndo: boolean
}

export const DEFAULT_GESTURES: GestureSettings = {
  scribble: true,
  circleLasso: true,
  straighten: true,
  tapUndo: true,
}

function pathLength(pts: Point[]): number {
  let len = 0
  for (let i = 1; i < pts.length; i++) {
    len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
  }
  return len
}

/**
 * Count direction changes along one axis whose *excursion* (the distance between two
 * consecutive turning points) reaches `minAmp`. Small wiggles are ignored.
 */
function bigReversals(values: number[], minAmp: number): number {
  let count = 0
  let dir = 0 // sign of the current run, 0 until it has travelled minAmp
  let ref = values[0] // last turning point
  let best = values[0] // furthest value reached in the current run
  for (let i = 1; i < values.length; i++) {
    const v = values[i]
    if (dir === 0) {
      if (Math.abs(v - ref) >= minAmp) {
        dir = v > ref ? 1 : -1
        best = v
      }
      continue
    }
    if ((dir > 0 && v > best) || (dir < 0 && v < best)) {
      best = v
      continue
    }
    if ((dir > 0 ? best - v : v - best) >= minAmp) {
      count++
      dir = -dir
      ref = best
      best = v
    }
  }
  return count
}

/**
 * Scribble-to-erase: a deliberate back-and-forth scratch over a small area.
 *
 * Telling a scratch from handwriting is the whole difficulty: cursive is full of arches and
 * loops that reverse direction constantly, so counting reversals (the old test) classified
 * ordinary cursive words as scribbles and erased them as they were written. A scratch is
 * instead distinguished *structurally*, by how it covers its own bounding box:
 *
 *  - it sweeps the full width of the box and comes back — 2+ big turns along one axis, where
 *    "big" means the excursion spans most of that axis. Cursive loops are a small fraction of
 *    the word width, so they never qualify no matter how many of them there are.
 *  - it oscillates across the other axis — 4+ turns with a real amplitude (the zigzag of the
 *    scratch), mirrored for vertical scratches.
 *  - it is dense: the path is several times longer than the box diagonal.
 *
 * A very smooth, perfectly straight three-sweep scrub falls through (it is geometrically the
 * same as writing three z's) — a stroke that is not recognised is kept as ink instead of
 * erasing anything, so the failure mode is safe.
 */
export function isScribble(pts: Point[]): boolean {
  if (pts.length < 12) return false
  const b = strokesBounds([{ id: '', tool: 'pen', color: '', width: 1, points: pts }])
  if (!b) return false
  const w = b.maxX - b.minX
  const h = b.maxY - b.minY
  const span = Math.max(w, h)
  if (span < 24 || span > 480) return false
  if (h < 12 || h > 170) return false
  const len = pathLength(pts)
  if (len < Math.hypot(w, h) * 2.2) return false

  const xr = bigReversals(
    pts.map((p) => p.x),
    Math.max(14, w * 0.3),
  )
  const yr = bigReversals(
    pts.map((p) => p.y),
    Math.max(10, h * 0.25),
  )
  return (xr >= 2 && yr >= 4) || (yr >= 2 && xr >= 4)
}

/** Shoelace area of a (possibly self-intersecting) closed polyline, in page units². */
export function loopArea(pts: Point[]): number {
  let sum = 0
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    sum += pts[j].x * pts[i].y - pts[i].x * pts[j].y
  }
  return Math.abs(sum) / 2
}

/** How tightly a stroke returns to its own start, relative to its size. */
export function closureRatio(pts: Point[]): number {
  const b = strokesBounds([{ id: '', tool: 'pen', color: '', width: 1, points: pts }])
  if (!b) return 1
  const diag = Math.hypot(b.maxX - b.minX, b.maxY - b.minY)
  if (diag < 1) return 1
  return Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) / diag
}

/** A closed-enough stroke to be snapped into a shape by draw-and-hold. */
export function isClosedShape(pts: Point[]): boolean {
  if (pts.length < 10) return false
  const b = strokesBounds([{ id: '', tool: 'pen', color: '', width: 1, points: pts }])
  if (!b) return false
  const diag = Math.hypot(b.maxX - b.minX, b.maxY - b.minY)
  if (diag < 28) return false
  const closeDist = Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y)
  return closeDist <= Math.max(16, diag * 0.2)
}

export function pointInPolygon(x: number, y: number, poly: Point[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x
    const yi = poly[i].y
    const xj = poly[j].x
    const yj = poly[j].y
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/**
 * A closed loop big enough to act as a lasso. The closure and area gates are deliberately
 * strict: a cursive loop (o, e, l) closes tightly but encloses almost no area, and a
 * half-finished word can happen to close too — neither may swallow the stroke the user just
 * wrote, so a loop only selects when it really is a drawn circle.
 */
export function isLassoLoop(pts: Point[]): boolean {
  if (pts.length < 14) return false
  const b = strokesBounds([{ id: '', tool: 'pen', color: '', width: 1, points: pts }])
  if (!b) return false
  const w = b.maxX - b.minX
  const h = b.maxY - b.minY
  const diag = Math.hypot(w, h)
  if (diag < 60) return false
  const closeDist = Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y)
  if (closeDist > diag * 0.18) return false
  const len = pathLength(pts)
  if (len < diag * 1.6) return false
  if (loopArea(pts) < 2500) return false
  // must enclose some area: check a few interior sample points
  const cx = (b.minX + b.maxX) / 2
  const cy = (b.minY + b.maxY) / 2
  let insideCount = 0
  for (const dx of [-0.2, 0, 0.2]) {
    for (const dy of [-0.2, 0, 0.2]) {
      if (pointInPolygon(cx + dx * w, cy + dy * h, pts)) insideCount++
    }
  }
  return insideCount >= 3
}

/** Strokes fully enclosed by the loop — the ones a lasso may reasonably select. */
export function strokesInsideLoop(strokes: Stroke[], loop: Point[]): Stroke[] {
  return strokes.filter((s) => {
    if (s.text) {
      const b = strokeBounds(s)
      if (!b) return false
      // a text box is selected when its frame is inside the loop
      return (
        pointInPolygon(b.minX, b.minY, loop) &&
        pointInPolygon(b.maxX, b.minY, loop) &&
        pointInPolygon(b.maxX, b.maxY, loop) &&
        pointInPolygon(b.minX, b.maxY, loop)
      )
    }
    return s.points.every((p) => pointInPolygon(p.x, p.y, loop))
  })
}

export function strokesInLoop(strokes: Stroke[], loop: Point[]): Stroke[] {
  const out: Stroke[] = []
  for (const s of strokes) {
    for (let i = 0; i < s.points.length; i += 2) {
      const p = s.points[i]
      if (pointInPolygon(p.x, p.y, loop)) {
        out.push(s)
        break
      }
    }
  }
  return out
}

/**
 * The strokes a freehand lasso picks up: everything the loop passes over.
 *
 * The loop is closed on itself, and a stroke is taken when any of its points falls inside it —
 * the hand may have drawn the loop around a word, through a picture, or across a scatter of
 * strokes, and whatever it touched is what the reader meant. The bounding boxes are compared
 * first, so a page full of ink does not pay for a point-in-polygon test on every stroke.
 */
export function strokesInLasso(strokes: Stroke[], loop: Point[]): Stroke[] {
  if (loop.length < 3) return []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of loop) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  const out: Stroke[] = []
  for (const s of strokes) {
    const b = strokeBounds(s)
    if (!b) continue
    if (b.maxX < minX || b.minX > maxX || b.maxY < minY || b.minY > maxY) continue
    let inside = false
    for (const p of s.points) {
      if (pointInPolygon(p.x, p.y, loop)) {
        inside = true
        break
      }
    }
    if (inside) out.push(s)
  }
  return out
}

export function strokesInRect(
  strokes: Stroke[],
  rect: { x0: number; y0: number; x1: number; y1: number },
): Stroke[] {
  const minX = Math.min(rect.x0, rect.x1)
  const maxX = Math.max(rect.x0, rect.x1)
  const minY = Math.min(rect.y0, rect.y1)
  const maxY = Math.max(rect.y0, rect.y1)
  const out: Stroke[] = []
  for (const s of strokes) {
    if (s.text) {
      const b = strokeBounds(s)
      if (b && b.minX >= minX && b.maxX <= maxX && b.minY >= minY && b.maxY <= maxY) out.push(s)
      continue
    }
    let inCount = 0
    for (const p of s.points) {
      if (p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY) inCount++
      else {
        inCount = -1
        break
      }
    }
    if (inCount === s.points.length) out.push(s)
  }
  return out
}

/** Detect a nearly-straight stroke (used with draw-and-hold). */
export function isStraightish(pts: Point[]): boolean {
  if (pts.length < 4) return false
  const a = pts[0]
  const b = pts[pts.length - 1]
  const direct = Math.hypot(b.x - a.x, b.y - a.y)
  if (direct < 24) return false
  const len = pathLength(pts)
  return len <= direct * 1.12
}

function avgW(pts: Point[]): number {
  let sum = 0
  for (const p of pts) sum += p.w
  return sum / pts.length
}

export function straightLineStroke(stroke: Stroke): Stroke {
  const a = stroke.points[0]
  const b = stroke.points[stroke.points.length - 1]
  const w = avgW(stroke.points)
  return {
    id: uid('s_'),
    tool: stroke.tool,
    color: stroke.color,
    width: stroke.width,
    pen: stroke.pen,
    points: [
      { x: a.x, y: a.y, w },
      { x: b.x, y: b.y, w },
    ],
  }
}

/* --------------------------- what a loop really is --------------------------- */

/** Walks a closed polyline at an even spacing, so no sample carries more weight than another. */
function resampleLoop(pts: Point[], step: number): Point[] {
  const n = pts.length
  const out: Point[] = []
  let carry = 0
  for (let i = 0; i < n; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    if (d < 1e-6) continue
    let t = carry
    while (t <= d) {
      out.push({ x: a.x + ((b.x - a.x) * t) / d, y: a.y + ((b.y - a.y) * t) / d, w: 1 })
      t += step
    }
    carry = t - d
  }
  return out
}

/** A cyclo-symmetric 1-2-1 pass: sensor jitter must not read as a corner. */
function smoothLoop(loop: Point[]): Point[] {
  const m = loop.length
  const pass = (src: Point[]): Point[] =>
    src.map((p, i) => {
      const a = src[(i - 1 + m) % m]
      const b = src[(i + 1) % m]
      return { x: (a.x + 2 * p.x + b.x) / 4, y: (a.y + 2 * p.y + b.y) / 4, w: 1 }
    })
  let out = loop
  for (let i = 0; i < 2; i++) out = pass(out)
  return out
}

/**
 * The vertices a closed stroke really has: Douglas–Peucker with a tolerance that scales with
 * the shape, started from the point furthest from the centroid — which is where a corner is on
 * every shape worth snapping to, so no edge is measured as if it had a corner in its middle.
 *
 * This is what tells a triangle from a circle: a hand-drawn triangle keeps three vertices
 * however wobbly its edges are, a rectangle keeps four, and a circle — which turns a little
 * everywhere instead of a lot in three places — keeps eight or more. Counting corners also
 * needs no aspect-ratio guesswork, which is why a long thin ellipse no longer reads as a
 * rectangle and a drawn triangle no longer reads as one either.
 */
function shapeVertices(loop: Point[], tol: number): Point[] {
  const n = loop.length
  if (n < 4) return loop.slice()
  let cx = 0
  let cy = 0
  for (const p of loop) {
    cx += p.x
    cy += p.y
  }
  cx /= n
  cy /= n
  let start = 0
  let far = -1
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(loop[i].x - cx, loop[i].y - cy)
    if (d > far) {
      far = d
      start = i
    }
  }
  const rot: Point[] = []
  for (let i = 0; i <= n; i++) rot.push(loop[(start + i) % n])
  const keep = new Array<boolean>(rot.length).fill(false)
  keep[0] = true
  keep[rot.length - 1] = true
  const stack: Array<[number, number]> = [[0, rot.length - 1]]
  while (stack.length) {
    const [a, b] = stack.pop() as [number, number]
    const ax = rot[a].x
    const ay = rot[a].y
    const vx = rot[b].x - ax
    const vy = rot[b].y - ay
    const len = Math.hypot(vx, vy)
    let worst = -1
    let wi = -1
    for (let i = a + 1; i < b; i++) {
      const p = rot[i]
      const d = len < 1e-6 ? Math.hypot(p.x - ax, p.y - ay) : Math.abs((p.x - ax) * vy - (p.y - ay) * vx) / len
      if (d > worst) {
        worst = d
        wi = i
      }
    }
    if (wi > 0 && worst > tol) {
      keep[wi] = true
      stack.push([a, wi], [wi, b])
    }
  }
  const out: Point[] = []
  for (let i = 0; i < rot.length - 1; i++) if (keep[i]) out.push(rot[i])
  return out
}

export type HeldShape = 'line' | 'triangle' | 'rect' | 'ellipse' | null

/** Mean distance from a loop's samples to a candidate outline, in units of the diagonal. */
function outlineError(loop: Point[], candidate: Point[], diag: number): number {
  const n = candidate.length
  let sum = 0
  for (const p of loop) {
    let best = Infinity
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = candidate[j]
      const b = candidate[i]
      const vx = b.x - a.x
      const vy = b.y - a.y
      const l2 = vx * vx + vy * vy || 1e-6
      let u = ((p.x - a.x) * vx + (p.y - a.y) * vy) / l2
      u = u < 0 ? 0 : u > 1 ? 1 : u
      const d = Math.hypot(p.x - (a.x + vx * u), p.y - (a.y + vy * u))
      if (d < best) best = d
    }
    sum += best
  }
  return sum / (loop.length * diag)
}

/**
 * Classify a held stroke into a cleaned-up shape. The order matters: a straight stroke is a
 * line, three corners are a triangle (that is what a drawn triangle is, and reading it as a
 * rectangle was the old bug), four corners are a rectangle, and anything smoother is judged by
 * which of the three closed shapes it sits closest to.
 */
export function classifyHeldShape(stroke: Stroke, isClosed: boolean): HeldShape {
  const pts = stroke.points
  if (isStraightish(pts)) return 'line'
  if (!isClosed || pts.length < 10) return null
  const b = strokesBounds([stroke])
  if (!b) return null
  const w = b.maxX - b.minX
  const h = b.maxY - b.minY
  if (Math.max(w, h) < 28) return null
  const diag = Math.hypot(w, h) || 1
  // resample by length, never by sample count, so a fast flick reads like a slow stroke
  const loop = smoothLoop(resampleLoop(pts, Math.max(2.5, diag / 40)))
  const verts = shapeVertices(loop, Math.max(2.5, diag * 0.035))
  if (verts.length <= 3) {
    // A loop that encloses almost nothing is a doubled line or a scribble, not a shape: an
    // outline with two vertices and no area inside it must not snap to a triangle.
    const fill = loopArea(pts) / Math.max(1, w * h)
    return fill < 0.18 ? null : 'triangle'
  }
  if (verts.length === 4) return 'rect'
  const box: Bounds = { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY }
  const err = {
    rect: outlineError(loop, rectPoints(box), diag),
    ellipse: outlineError(loop, ellipsePoints(box), diag),
    triangle: outlineError(loop, trianglePoints(box), diag),
  }
  if (err.rect <= err.ellipse && err.rect <= err.triangle) return 'rect'
  return err.ellipse <= err.triangle ? 'ellipse' : 'triangle'
}

/**
 * The cleaned-up stroke a held loop snaps to: a rectangle or triangle with exact corners, an
 * ellipse inscribed in the drawn box. A triangle keeps the three corners it was drawn with —
 * there is no reason to straighten the one shape that already has the corners the reader
 * meant — while the others are squared off to the box the loop spans, which is what
 * "straighten this" means for them.
 *
 * The nib the loop was written with is kept, so a brush circle stays a brush shape, and the
 * result is marked with its `shape` — which is what tells the renderer to leave the geometry
 * exactly as it is instead of smoothing its corners away.
 */
export function snappedShapeStroke(stroke: Stroke, shape: Exclude<HeldShape, null | 'line'>): Stroke | null {
  const pts = stroke.points
  const b = strokesBounds([stroke])
  if (!b || !pts.length) return null
  const w = avgW(pts)
  const diag = Math.hypot(b.maxX - b.minX, b.maxY - b.minY) || 1
  let points: Point[]
  if (shape === 'ellipse') {
    points = ellipsePoints(b)
  } else if (shape === 'triangle') {
    const verts = shapeVertices(smoothLoop(resampleLoop(pts, Math.max(2.5, diag / 40))), Math.max(2.5, diag * 0.035))
    points = verts.length === 3 ? sharpPolygon(verts) : trianglePoints(b)
  } else {
    points = rectPoints(b)
  }
  return {
    id: uid('s_'),
    tool: stroke.tool,
    color: stroke.color,
    width: stroke.width,
    pen: stroke.pen,
    shape,
    points: points.map((p) => ({ ...p, w })),
  }
}
