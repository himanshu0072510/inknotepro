import type { Point } from '../types'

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
