import type { Point, Stroke } from '../types'
import { uid } from './id'
import { segDistSq, strokeHit } from './util'

/**
 * The partial eraser: instead of taking whole strokes off the page, it cuts out the part of a
 * stroke the swipe crossed and leaves the pieces behind. This module owns the cutting; the page
 * view owns the swipe (a step of it is passed in at a time) and the undo entry.
 */

/** How far a point sits from the eraser's swipe, squared: the swipe is the band of radius `r`
 *  around the path, and the closest approach to its segments is the closest the swipe came. */
function swipeDistSq(x: number, y: number, path: readonly Point[]): number {
  if (path.length === 1) {
    const dx = x - path[0].x
    const dy = y - path[0].y
    return dx * dx + dy * dy
  }
  let best = Number.POSITIVE_INFINITY
  for (let i = 1; i < path.length; i++) {
    const d = segDistSq(x, y, path[i - 1].x, path[i - 1].y, path[i].x, path[i].y)
    if (d < best) best = d
  }
  return best
}

/**
 * The parts of a stroke that survive one step of the partial eraser. The eraser is a circle of
 * `radius` swept along `path` — a single point when the reader just dabs — widened by half the
 * stroke's own width, and every sample that falls inside it is cut away. What is left of a cut
 * stroke comes back as one stroke per run of surviving samples (three samples minimum: one or
 * two would be the dot or nub the line would round to at the edge of the cut, and leaving those
 * behind would bead it), each with a fresh id and no shape tag, since a piece of a rectangle is
 * not a rectangle.
 *
 * A stroke the swipe misses is handed straight back — the very same object, so a caller can
 * tell by identity that nothing happened — and one the swipe covers completely leaves nothing.
 * Text boxes, shapes and pictures are whole objects, not lines of ink: the eraser takes them
 * away rather than slicing a letter — or a photograph — in half.
 */
export function trimStroke(s: Stroke, path: readonly Point[], radius: number): Stroke[] {
  if (!path.length || !s.points.length) return [s]
  if (s.text || s.picture || s.shape || s.points.length < 2) {
    return path.some((p) => strokeHit(s, p.x, p.y, radius)) ? [] : [s]
  }
  const r = radius + s.width / 2
  const r2 = r * r
  const out: Stroke[] = []
  let run: Point[] = []
  const flush = () => {
    if (run.length >= 3) out.push({ ...s, id: uid('s_'), points: run, shape: undefined })
    run = []
  }
  for (const p of s.points) {
    if (swipeDistSq(p.x, p.y, path) <= r2) flush()
    else run.push(p)
  }
  flush()
  if (out.length === 1 && out[0].points.length === s.points.length) return [s]
  return out
}
