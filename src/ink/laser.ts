import type { LaserSettings } from '../types'

/**
 * The laser pointer's trail: a live line of light on the page that follows the pointer while
 * it is down and, the moment the pointer lifts, fades away together over `fade` seconds.
 * Nothing here is ever committed as ink — the trail lives on its own canvas, is never part of
 * the notebook's strokes, and is gone a few seconds after the pointer stops.
 */
export interface LaserPoint {
  /** page units, like every other point the page draws */
  x: number
  y: number
  /** when the sample arrived, in ms on the same clock as `performance.now()` */
  t: number
}

/** The five colours a laser comes in. */
export const LASER_COLORS = ['#ff3b30', '#ff9f0a', '#34c759', '#0a84ff', '#ff2d95'] as const

export const DEFAULT_LASER: LaserSettings = {
  color: LASER_COLORS[0],
  /** seconds the trail takes to fade away once the pointer lifts */
  fade: 2,
  /** seconds of path the bright tail behind the tip holds */
  tail: 0.5,
  /** the tail's thickness, in page units */
  tailWidth: 10,
}

/**
 * Where in its life a point is: 1 = arrived, 0 = gone. While the pointer is still down every
 * point answers 1 — a laser does not dim behind your hand while you are drawing with it, so the
 * line stays lit from the first sample to the nib. The fade is a clock that starts at the lift,
 * and it takes the whole trail down together.
 */
function lifeAt(s: LaserSettings, liftedAt: number | null, now: number): number {
  if (liftedAt === null) return 1
  const span = Math.max(0.2, s.fade) * 1000
  const age = now - liftedAt
  return age >= span ? 0 : 1 - age / span
}

/** Mix a hex colour towards white by `t` (0..1) — the white-hot core of the tail. */
function lighten(hex: string, t: number): string {
  const n = Number.parseInt(hex.replace('#', ''), 16)
  if (!Number.isFinite(n)) return hex
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  const mix = (c: number) => Math.round(c + (255 - c) * t)
  return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`
}

/**
 * Paint the trail in page units. The caller has the same transform on the context as the ink
 * layers, so a laser stays where it was drawn when the page is panned or zoomed.
 *
 * Three parts, drawn additively so they read as light rather than paint:
 *  - the line itself: one polyline through every sample, at full brightness and with no halo
 *    around it — a beam is a line, not a soft envelope — so a slow hand and a fast sweep leave
 *    the same crisp stroke;
 *  - the white-hot leading edge: the last `tail` seconds of the path, drawn in the colour mixed
 *    well towards white;
 *  - the spot at the tip, a radial gradient in the laser's own colour.
 *
 * `liftedAt` is the moment the pointer last lifted, or null while it is still down: it is the
 * only thing that starts the fade. The whole trail shares one life at any instant, which is why
 * it is painted in a single pass per part rather than a segment at a time.
 */
export function drawLaser(
  ctx: CanvasRenderingContext2D,
  pts: readonly LaserPoint[],
  s: LaserSettings,
  now: number,
  liftedAt: number | null = null,
): void {
  if (!pts.length) return
  const w = Math.max(2, s.tailWidth)
  const k = lifeAt(s, liftedAt, now)
  if (k <= 0) return
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  ctx.lineJoin = 'round'
  ctx.lineCap = 'butt'

  // the line
  ctx.globalAlpha = 0.9 * k
  ctx.strokeStyle = s.color
  ctx.lineWidth = Math.max(0.9, w * 0.5)
  ctx.beginPath()
  ctx.moveTo(pts[0].x, pts[0].y)
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y)
  ctx.stroke()

  // the white-hot leading edge: the last `tail` seconds of path *before the tip*. The cut hangs
  // off the tip's own arrival, not off the clock, so a pointer that stops moving takes the tail
  // nowhere — the segment you were writing stays lit until the next sample or the lift.
  ctx.lineCap = 'round'
  const cut = pts[pts.length - 1].t - Math.max(0.05, s.tail) * 1000
  let first = pts.length - 1
  while (first > 0 && pts[first - 1].t >= cut) first--
  if (pts.length - first >= 2) {
    ctx.globalAlpha = 0.95 * k
    ctx.strokeStyle = lighten(s.color, 0.85)
    ctx.lineWidth = Math.max(0.7, w * 0.34)
    ctx.beginPath()
    ctx.moveTo(pts[first].x, pts[first].y)
    for (let i = first + 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y)
    ctx.stroke()
  }

  // the spot itself
  const tip = pts[pts.length - 1]
  const r = w * 0.95
  const grad = ctx.createRadialGradient(tip.x, tip.y, 0, tip.x, tip.y, r)
  grad.addColorStop(0, lighten(s.color, 0.9))
  grad.addColorStop(0.45, s.color)
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)')
  ctx.globalAlpha = 0.95 * k
  ctx.fillStyle = grad
  ctx.beginPath()
  ctx.arc(tip.x, tip.y, r, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
}
