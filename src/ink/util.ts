import type { Stroke } from '../types'
import { textBounds, textHit } from './text'
import { pictureBounds, pictureHit } from './image'

export { uid } from './id'

export interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export function expandBounds(b: Bounds | null, x: number, y: number, pad = 0): Bounds {
  if (!b) return { minX: x - pad, minY: y - pad, maxX: x + pad, maxY: y + pad }
  if (x - pad < b.minX) b.minX = x - pad
  if (y - pad < b.minY) b.minY = y - pad
  if (x + pad > b.maxX) b.maxX = x + pad
  if (y + pad > b.maxY) b.maxY = y + pad
  return b
}

export function strokeBounds(s: Stroke): Bounds | null {
  if (s.picture) return pictureBounds(s)
  if (s.text) return textBounds(s)
  let b: Bounds | null = null
  const pad = s.width / 2 + 1
  for (const p of s.points) b = expandBounds(b, p.x, p.y, pad)
  return b
}

export function strokesBounds(strokes: Stroke[]): Bounds | null {
  let b: Bounds | null = null
  for (const s of strokes) {
    const sb = strokeBounds(s)
    if (!sb) continue
    if (!b) b = { ...sb }
    else {
      b.minX = Math.min(b.minX, sb.minX)
      b.minY = Math.min(b.minY, sb.minY)
      b.maxX = Math.max(b.maxX, sb.maxX)
      b.maxY = Math.max(b.maxY, sb.maxY)
    }
  }
  return b
}

/** Squared distance from a point to a segment — shared by hit-testing and the partial eraser. */
export function segDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax
  const aby = by - ay
  const apx = px - ax
  const apy = py - ay
  const abLenSq = abx * abx + aby * aby
  let t = abLenSq > 0 ? (apx * abx + apy * aby) / abLenSq : 0
  t = Math.max(0, Math.min(1, t))
  const cx = ax + abx * t
  const cy = ay + aby * t
  const dx = px - cx
  const dy = py - cy
  return dx * dx + dy * dy
}

export function strokeHit(s: Stroke, x: number, y: number, radius: number): boolean {
  if (s.picture) return pictureHit(s, x, y, radius)
  if (s.text) return textHit(s, x, y, radius)
  const pts = s.points
  if (!pts.length) return false
  const r = radius + s.width / 2
  if (pts.length === 1) {
    return (x - pts[0].x) ** 2 + (y - pts[0].y) ** 2 <= r * r
  }
  const r2 = r * r
  for (let i = 1; i < pts.length; i++) {
    if (segDistSq(x, y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= r2) return true
  }
  return false
}

/**
 * Scale strokes about a fixed point (the anchor corner during a resize). `sx`/`sy` may be
 * negative, which mirrors the ink — deliberate, and undoable. The stroke's base width scales
 * with the average factor and each point keeps its own pressure/velocity factor, so a
 * resized stroke still looks like the same nib laid down more ink.
 */
export function scaleStrokes(
  strokes: Stroke[],
  ox: number,
  oy: number,
  sx: number,
  sy: number,
): Stroke[] {
  const atLeast = (v: number): number => {
    if (!Number.isFinite(v)) return 1
    if (Math.abs(v) >= 0.05) return v
    return (v < 0 ? -1 : 1) * 0.05
  }
  const fx = atLeast(sx)
  const fy = atLeast(sy)
  const wf = Math.max(0.05, (Math.abs(fx) + Math.abs(fy)) / 2)
  return strokes.map((s) => ({
    ...s,
    width: Math.max(0.4, s.width * wf),
    points: s.points.map((p) => ({ ...p, x: ox + (p.x - ox) * fx, y: oy + (p.y - oy) * fy })),
  }))
}

/** Rotate strokes about a point, width untouched (a rotation lays down the same ink). */
export function rotateStrokes(strokes: Stroke[], cx: number, cy: number, angle: number): Stroke[] {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return strokes.map((s) => ({
    ...s,
    points: s.points.map((p) => {
      const dx = p.x - cx
      const dy = p.y - cy
      return { ...p, x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos }
    }),
  }))
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

export interface Transform2D {
  a: number
  b: number
  c: number
  d: number
  e: number
  f: number
  inverse(): Transform2D
}

/**
 * Converts a client (viewport) point into page coordinates.
 * `scale` = css pixels per page unit (bounding rect width / page width).
 * `originX/Y` = client coordinates of the page's top-left corner.
 */
export function clientToPage(
  clientX: number,
  clientY: number,
  originX: number,
  originY: number,
  scale: number,
): { x: number; y: number } {
  return { x: (clientX - originX) / scale, y: (clientY - originY) / scale }
}
