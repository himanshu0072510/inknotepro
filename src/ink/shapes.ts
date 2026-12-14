import type { Bounds } from './util'
import type { Point, ShapeKind, Stroke } from '../types'
import { uid } from './id'

/**
 * The Shape tool: straight lines, arrows, and closed shapes laid down as strokes.
 *
 * Every shape is plain ink — a polyline of points with a constant width factor — so the whole
 * app already knows what to do with it: select it, drag it, resize and rotate it, erase it,
 * copy it, export it, and undo it. Nothing here is a new kind of object, which is the same
 * trick the draw-and-hold gesture uses when it snaps a wobbly circle into an ellipse.
 *
 * The geometry is exact: a corner is one point, a line is two. The renderer leaves `shape`
 * strokes unsmoothed and miters their corners, so a rectangle leaves four straight sides and
 * four right angles instead of a rounded sketch of one.
 */

export const SHAPES: Array<{ id: ShapeKind; label: string; hint: string }> = [
  { id: 'line', label: 'Line', hint: 'A straight line' },
  { id: 'arrow', label: 'Arrow', hint: 'A line with an arrowhead' },
  { id: 'rect', label: 'Rectangle', hint: 'A rectangle with square corners' },
  { id: 'ellipse', label: 'Ellipse', hint: 'An ellipse inside the dragged box' },
  { id: 'triangle', label: 'Triangle', hint: 'A triangle with square corners' },
]

/** Points around a full ellipse; a closed curve needs samples, a corner does not. */
const ARC_STEPS = 84

/** A shape needs to be dragged at least this far before it is a shape and not a stray tap
 *  (page units — about 3 mm, so a tap with the Shape tool leaves nothing behind). */
export const SHAPE_MIN_DRAG = 12

/** Modifier keys held during the drag: shift squares it off, alt grows it from the centre. */
export interface ShapeDrag {
  constrain?: boolean
  fromCentre?: boolean
}

/** The box a drag spans, with the keyboard modifiers of the drag applied to it. */
export function dragBox(a: Point, b: Point, drag: ShapeDrag = {}): Bounds {
  let dx = b.x - a.x
  let dy = b.y - a.y
  if (drag.constrain && (dx !== 0 || dy !== 0)) {
    const side = Math.max(Math.abs(dx), Math.abs(dy))
    dx = side * (dx < 0 ? -1 : 1)
    dy = side * (dy < 0 ? -1 : 1)
  }
  if (drag.fromCentre) {
    return { minX: a.x - Math.abs(dx), minY: a.y - Math.abs(dy), maxX: a.x + Math.abs(dx), maxY: a.y + Math.abs(dy) }
  }
  return {
    minX: Math.min(a.x, a.x + dx),
    minY: Math.min(a.y, a.y + dy),
    maxX: Math.max(a.x, a.x + dx),
    maxY: Math.max(a.y, a.y + dy),
  }
}

/** The far end of a straight line as the drag asked for it: shift snaps it to 45° steps. */
export function dragEnd(a: Point, b: Point, drag: ShapeDrag = {}): Point {
  if (!drag.constrain) return b
  const len = Math.hypot(b.x - a.x, b.y - a.y)
  if (len < 1) return b
  const step = Math.PI / 4
  const angle = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / step) * step
  return { x: a.x + Math.cos(angle) * len, y: a.y + Math.sin(angle) * len, w: b.w }
}

function px(x: number, y: number): Point {
  return { x, y, w: 1 }
}

/** The four corners of a box, clockwise from its top-right, closed back onto the first. */
export function sharpPolygon(corners: Point[]): Point[] {
  const out = corners.map((c) => px(c.x, c.y))
  if (out.length) out.push({ ...out[0] })
  return out
}

/** An ellipse inscribed in a box, sampled densely enough to read as a smooth curve. */
export function ellipsePoints(b: Bounds): Point[] {
  const cx = (b.minX + b.maxX) / 2
  const cy = (b.minY + b.maxY) / 2
  const rx = Math.abs(b.maxX - b.minX) / 2
  const ry = Math.abs(b.maxY - b.minY) / 2
  const out: Point[] = []
  for (let i = 0; i <= ARC_STEPS; i++) {
    const a = (i / ARC_STEPS) * Math.PI * 2
    out.push(px(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry))
  }
  return out
}

/** The corners of a rectangle around a box, closed into a loop. */
export function rectPoints(b: Bounds): Point[] {
  return sharpPolygon([
    px(b.maxX, b.minY),
    px(b.maxX, b.maxY),
    px(b.minX, b.maxY),
    px(b.minX, b.minY),
  ])
}

/** The corners of a triangle standing on the box's base, closed into a loop. */
export function trianglePoints(b: Bounds): Point[] {
  return sharpPolygon([px((b.minX + b.maxX) / 2, b.minY), px(b.maxX, b.maxY), px(b.minX, b.maxY)])
}

/** A short arrowhead at `tip`, pointing away from `from`. */
function arrowHead(from: Point, tip: Point, width: number): Point[] {
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x)
  const len = Math.max(10, width * 6)
  const spread = Math.PI / 7
  const left = px(tip.x - Math.cos(angle - spread) * len, tip.y - Math.sin(angle - spread) * len)
  const right = px(tip.x - Math.cos(angle + spread) * len, tip.y - Math.sin(angle + spread) * len)
  // two edges meeting at the tip: three points, no resampling, so the head stays sharp
  return [left, px(tip.x, tip.y), right]
}

export interface ShapeStyle {
  color: string
  width: number
}

/**
 * The strokes a drag from `a` to `b` lays down: one for a line or closed shape, two for an
 * arrow (shaft plus head — one stroke cannot lift the pen).
 */
export function shapeStrokes(kind: ShapeKind, a: Point, b: Point, style: ShapeStyle, drag: ShapeDrag = {}): Stroke[] {
  const base = {
    tool: 'pen' as const,
    color: style.color,
    width: style.width,
    pen: 'ballpoint' as const,
    shape: kind,
  }
  const make = (points: Point[]): Stroke => ({ ...base, id: uid('s_'), points })

  if (kind === 'line') {
    const end = dragEnd(a, b, drag)
    return [make([px(a.x, a.y), px(end.x, end.y)])]
  }
  const box = dragBox(a, b, drag)
  if (kind === 'arrow') {
    const end = dragEnd(a, b, drag)
    const len = Math.hypot(end.x - a.x, end.y - a.y) || 1
    const headLen = Math.min(Math.max(10, style.width * 6), len * 0.6)
    const ux = (end.x - a.x) / len
    const uy = (end.y - a.y) / len
    const shaftEnd = px(end.x - ux * headLen * 0.85, end.y - uy * headLen * 0.85)
    return [make([px(a.x, a.y), shaftEnd]), make(arrowHead(a, px(end.x, end.y), style.width))]
  }
  if (kind === 'ellipse') return [make(ellipsePoints(box))]
  if (kind === 'triangle') return [make(trianglePoints(box))]
  return [make(rectPoints(box))]
}
