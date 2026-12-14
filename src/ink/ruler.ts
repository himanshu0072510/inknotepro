import type { RulerSettings } from '../types'

/**
 * The straight edge: a ruler and a protractor lying on the page, and the two things the rest
 * of the app asks of them.
 *
 * Both are drawn to scale — the page is a real sheet, 96 units to the inch (see `paper.ts`),
 * so a centimetre is 37.8 units and the ticks can be trusted — and both have one *drawing
 * edge*: the ruler's long top side and the protractor's baseline, which is the local x axis.
 * A stroke that begins on the edge is locked to it (`rulerLockAt`), and every later sample is
 * pulled back onto it (`projectOnLock`), which is what makes the drawn line straight.
 */

/** Page units per millimetre, and per inch: the page is 96 units to the inch. */
export const UNITS_PER_MM = 96 / 25.4
export const UNITS_PER_IN = 96

/** A 15 cm rule and a 12 cm protractor: the sizes a pencil case holds. */
export const RULER_LENGTH = 150 * UNITS_PER_MM
export const RULER_HEIGHT = 16 * UNITS_PER_MM
export const PROTRACTOR_RADIUS = 60 * UNITS_PER_MM

/** How near the drawing edge a stroke must start to be caught, and how far past its ends. */
export const RULER_SNAP = 26
export const RULER_END = 60
/**
 * Where the pen is held: a little above the plastic, not on its edge. The nib rests against
 * the rule's side, so the line it leaves lies just clear of it — and stays visible instead of
 * disappearing under the edge the moment the hand lifts.
 */
export const RULER_LIFT = 4

/** Where the edge lies before it is moved: level, across the top left of the page. */
export const DEFAULT_RULER: RulerSettings = { kind: 'off', x: 126, y: 300, angle: 0, imperial: false }

/** How far the drawing edge reaches either side of the origin, along the edge. */
export function edgeSpan(kind: RulerSettings['kind']): { from: number; to: number } {
  return kind === 'protractor' ? { from: -PROTRACTOR_RADIUS, to: PROTRACTOR_RADIUS } : { from: 0, to: RULER_LENGTH }
}

/** A line the pen is locked to: a point on it, and the unit direction along it. */
export interface RulerLock {
  x: number
  y: number
  ux: number
  uy: number
}

/**
 * The edge's grip on a stroke starting at (x, y), or null where the edge is not there. The
 * test is made in the edge's own frame — along it and across it — so the plastic can lie at
 * any angle. A stroke is caught only from just above the drawing edge (never from below it,
 * where the ruler's own body is) and within the edge's length, with a little room past the
 * ends so a line can start off the corner too.
 */
export function rulerLockAt(r: RulerSettings, x: number, y: number): RulerLock | null {
  if (r.kind === 'off') return null
  const c = Math.cos(r.angle)
  const s = Math.sin(r.angle)
  const dx = x - r.x
  const dy = y - r.y
  const along = dx * c + dy * s
  const across = -dx * s + dy * c
  const { from, to } = edgeSpan(r.kind)
  if (across < -RULER_SNAP || across > 8) return null
  if (along < from - RULER_END || along > to + RULER_END) return null
  // the pen runs along the plastic's side, a hair above its edge (see RULER_LIFT)
  return { x: r.x + s * RULER_LIFT, y: r.y - c * RULER_LIFT, ux: c, uy: s }
}

/** Where (x, y) falls on the locked edge: the line itself, at its closest point. */
export function projectOnLock(l: RulerLock, x: number, y: number): { x: number; y: number } {
  const t = (x - l.x) * l.ux + (y - l.y) * l.uy
  return { x: l.x + l.ux * t, y: l.y + l.uy * t }
}

/**
 * The angle a rotation settles on: whole degrees, with a soft magnet onto the 15° marks, so
 * a level edge (or a 45° one) is easy to hit while a free angle stays within reach.
 */
export function snapRulerAngle(angle: number): number {
  const deg = (angle * 180) / Math.PI
  const mark = Math.round(deg / 15) * 15
  return ((Math.abs(deg - mark) <= 4 ? mark : Math.round(deg)) * Math.PI) / 180
}

/** A line's angle from the page's horizontal, in degrees, whichever way round it was drawn. */
export function lineAngleDeg(dx: number, dy: number): number {
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI
  return (deg + 180) % 180
}

/** What the readout says while a stroke is locked to the edge: how long it is, at what angle. */
export function readoutText(len: number, deg: number, imperial: boolean): string {
  const size = imperial ? `${(len / UNITS_PER_IN).toFixed(2)}"` : `${(len / UNITS_PER_MM).toFixed(1)} mm`
  return `${size} · ${Math.round(deg)}°`
}

/**
 * The readout bubble, drawn on the live layer just above and right of the nib so it follows
 * the hand. Everything is sized in page units divided by the zoom, which keeps the bubble one
 * size on screen at any magnification while the text stays as sharp as the layer allows. Given
 * the page's own size the bubble keeps itself on the sheet: it flips to the other side of the
 * nib rather than hanging off an edge.
 */
export function drawReadout(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  zoom: number,
  color: string,
  bounds?: { w: number; h: number },
): void {
  const z = Math.max(zoom, 0.01)
  const font = 13 / z
  const margin = 6 / z
  ctx.save()
  ctx.font = `600 ${font}px ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const w = ctx.measureText(text).width + 18 / z
  const h = font + 12 / z
  const gap = 16 / z
  // above the nib by default; below it when the page's top edge is too close
  const above = y - 14 / z - h
  const top = !bounds || above >= margin ? above : y + 14 / z
  // to the right of the nib; to its left when that would run off the page
  const left = !bounds || x + gap + w <= bounds.w - margin ? x + gap : Math.max(margin, x - gap - w)
  ctx.beginPath()
  ctx.roundRect(left, top, w, h, 7 / z)
  ctx.fillStyle = 'rgba(20, 22, 28, 0.86)'
  ctx.fill()
  ctx.fillStyle = lightInk(color)
  ctx.fillText(text, left + w / 2, top + h / 2)
  ctx.restore()
}

/** The readout's text: white on the bubble, unless the ink itself is near-white. */
function lightInk(color: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim())
  if (!m) return '#ffffff'
  const n = parseInt(m[1], 16)
  const lum = (((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) / 255
  return lum > 0.82 ? '#dfe3ea' : '#ffffff'
}
