import type { Point } from '../types'
import { catmullRomToCubicBezier, type Element, type Segment } from './penpath'

/**
 * Ink is captured as raw pointer samples: they are noisy (sensor jitter) and their
 * pressure/velocity widths spike, which reads as "interrupted" handwriting. Everything
 * drawn on screen goes through this module first.
 *
 * Smoothing is stateless and cheap, so it can run on every animation frame of a live
 * stroke without feeding back into itself: callers keep raw samples and smooth a copy.
 */

const POSITION_KERNEL = [1, 2, 1] as const
const WIDTH_KERNEL = [1, 2, 3, 2, 1] as const

/**
 * Convert Point[] to Element[] for Catmull-Rom smoothing.
 */
function pointsToElements(pts: Point[]): Element[] {
  return pts.map((p) => ({ x: p.x, y: p.y, pressure: p.w, timestamp: 0 }))
}

/**
 * Smooth a stroke using Catmull-Rom splines (ported from rnote).
 * Returns cubic bezier segments for smooth, natural curves.
 * This replaces the convolution-based smoothing with true spline interpolation.
 */
export function smoothPointsCatmullRom(pts: Point[]): Point[] {
  if (pts.length < 3) return pts.map((p) => ({ ...p }))

  const elements = pointsToElements(pts)
  const segments: Segment[] = []

  // Emit first line segment
  segments.push({ type: 'line', end: elements[1] })

  // Sliding window of 4 points for Catmull-Rom
  for (let i = 0; i + 3 < elements.length; i++) {
    const p0 = elements[i]
    const p1 = elements[i + 1]
    const p2 = elements[i + 2]
    const p3 = elements[i + 3]
    const bezier = catmullRomToCubicBezier(p0, p1, p2, p3)
    segments.push({
      type: 'cubic',
      ctrl1: { ...bezier.cp1, pressure: p1.pressure, timestamp: p1.timestamp },
      ctrl2: { ...bezier.cp2, pressure: p2.pressure, timestamp: p2.timestamp },
      end: { ...bezier.end, pressure: p2.pressure, timestamp: p2.timestamp },
    })
  }

  // Handle final 2 points as line
  if (elements.length >= 2) {
    const lastIdx = elements.length - 1
    if (lastIdx > 1) {
      // Check if we already emitted a segment ending at the last point
      const lastSegment = segments[segments.length - 1]
      if (lastSegment.type === 'cubic') {
        const lastEnd = lastSegment.end
        const lastElement = elements[lastIdx]
        if (Math.hypot(lastEnd.x - lastElement.x, lastEnd.y - lastElement.y) > 0.1) {
          segments.push({ type: 'line', end: lastElement })
        }
      } else {
        segments.push({ type: 'line', end: elements[lastIdx] })
      }
    }
  }

  // Convert segments back to points for compatibility with existing rendering
  // We sample the cubic beziers to produce smooth points
  return sampleSegmentsToPoints(elements[0], segments)
}

/**
 * Sample cubic bezier segments into a dense point array for rendering.
 * This maintains compatibility with the existing Point[]-based render pipeline.
 */
function sampleSegmentsToPoints(start: Element, segments: Segment[]): Point[] {
  const points: Point[] = [{ x: start.x, y: start.y, w: start.pressure }]

  for (const seg of segments) {
    if (seg.type === 'line') {
      points.push({ x: seg.end.x, y: seg.end.y, w: seg.end.pressure })
    } else if (seg.type === 'cubic') {
      // Sample the cubic bezier at ~0.5mm intervals
      const dx = seg.end.x - start.x
      const dy = seg.end.y - start.y
      const len = Math.hypot(dx, dy)
      const steps = Math.max(1, Math.ceil(len / 0.5))

      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const mt = 1 - t
        const x = mt * mt * mt * start.x + 3 * mt * mt * t * seg.ctrl1.x + 3 * mt * t * t * seg.ctrl2.x + t * t * t * seg.end.x
        const y = mt * mt * mt * start.y + 3 * mt * mt * t * seg.ctrl1.y + 3 * mt * t * t * seg.ctrl2.y + t * t * t * seg.end.y
        // Interpolate pressure along the curve
        const p = mt * mt * mt * start.pressure + 3 * mt * mt * t * seg.ctrl1.pressure + 3 * mt * t * t * seg.ctrl2.pressure + t * t * t * seg.end.pressure
        points.push({ x, y, w: p })
      }
    }
  }

  return points
}

/**
 * Smooth a live stroke using Catmull-Rom (for live preview).
 * Keeps the last point as the current nib position (no lag).
 */
export function liveStrokeGeometryCatmullRom(pts: Point[]): Point[] {
  if (pts.length < 3) return pts.map((p) => ({ ...p }))

  const elements = pointsToElements(pts)
  const segments: Segment[] = []

  // Emit first line segment
  if (elements.length >= 2) {
    segments.push({ type: 'line', end: elements[1] })
  }

  // Sliding window - emit up to the second-to-last point for live preview
  for (let i = 0; i + 3 < elements.length; i++) {
    const p0 = elements[i]
    const p1 = elements[i + 1]
    const p2 = elements[i + 2]
    const p3 = elements[i + 3]
    const bezier = catmullRomToCubicBezier(p0, p1, p2, p3)
    segments.push({
      type: 'cubic',
      ctrl1: { ...bezier.cp1, pressure: p1.pressure, timestamp: p1.timestamp },
      ctrl2: { ...bezier.cp2, pressure: p2.pressure, timestamp: p2.timestamp },
      end: { ...bezier.end, pressure: p2.pressure, timestamp: p2.timestamp },
    })
  }

  // Add the last point as-is for live nib position
  if (elements.length >= 2) {
    const last = elements[elements.length - 1]
    const lastSegment = segments[segments.length - 1]
    if (lastSegment && (lastSegment.type !== 'line' || lastSegment.end.x !== last.x || lastSegment.end.y !== last.y)) {
      segments.push({ type: 'line', end: last })
    }
  }

  return sampleSegmentsToPoints(elements[0], segments)
}

/** Drops samples closer together than `min` page units (keeps first and last). */
export function decimate(pts: Point[], min = 0.35): Point[] {
  if (pts.length < 3) return pts
  const out: Point[] = [pts[0]]
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]
    const prev = out[out.length - 1]
    if (Math.hypot(p.x - prev.x, p.y - prev.y) >= min) out.push(p)
  }
  out.push(pts[pts.length - 1])
  return out
}

function convolve(values: number[], kernel: readonly number[]): number[] {
  const radius = (kernel.length - 1) / 2
  const total = kernel.reduce((a, b) => a + b, 0)
  const out = new Array<number>(values.length)
  for (let i = 0; i < values.length; i++) {
    let acc = 0
    for (let k = -radius; k <= radius; k++) {
      const j = Math.min(values.length - 1, Math.max(0, i + k))
      acc += values[j] * kernel[k + radius]
    }
    out[i] = acc / total
  }
  return out
}

/**
 * Smooths a stroke: positions through a 1-2-1 kernel (endpoints pinned so strokes keep
 * their exact start and end), widths through a wider 1-2-3-2-1 kernel so pressure and
 * speed modulation becomes a smooth taper instead of beads.
 */
export function smoothPoints(pts: Point[], positionPasses = 2, widthPasses = 2): Point[] {
  if (pts.length < 3) return pts.map((p) => ({ ...p }))
  let xs = pts.map((p) => p.x)
  let ys = pts.map((p) => p.y)
  let ws = pts.map((p) => p.w)
  for (let i = 0; i < positionPasses; i++) {
    xs = convolve(xs, POSITION_KERNEL)
    ys = convolve(ys, POSITION_KERNEL)
  }
  // keep the real endpoints: the kernel already clamps at the edges, but pin them anyway
  xs[0] = pts[0].x
  ys[0] = pts[0].y
  xs[pts.length - 1] = pts[pts.length - 1].x
  ys[pts.length - 1] = pts[pts.length - 1].y
  for (let i = 0; i < widthPasses; i++) ws = convolve(ws, WIDTH_KERNEL)
  return pts.map((_, i) => ({ x: xs[i], y: ys[i], w: ws[i] }))
}

/**
 * Narrows the width near both ends, so nibbed and brush pens lift off the paper instead
 * of stopping with a blunt blob. `ratio` is the fraction of the stroke used for the
 * taper, `floor` the width left at the very tip.
 */
export function taperEnds(pts: Point[], ratio = 0.12, floor = 0.45): Point[] {
  const n = pts.length
  if (n < 4) return pts
  const span = Math.max(2, Math.round(n * ratio))
  return pts.map((p, i) => {
    const edge = Math.min(i, n - 1 - i)
    if (edge >= span) return p
    const t = edge / span
    const eased = Math.sqrt(t) // quick recovery, long thin tail
    return { ...p, w: p.w * (floor + (1 - floor) * eased) }
  })
}

/** Bounding box of a point list, with optional padding. */
export function pointsBounds(pts: Point[], pad = 0): { x0: number; y0: number; x1: number; y1: number } | null {
  if (!pts.length) return null
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const p of pts) {
    if (p.x < x0) x0 = p.x
    if (p.y < y0) y0 = p.y
    if (p.x > x1) x1 = p.x
    if (p.y > y1) y1 = p.y
  }
  return { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad }
}
