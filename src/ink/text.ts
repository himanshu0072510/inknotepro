import type { Point, Stroke, TextFont, TextRun } from '../types'
import type { Bounds } from './util'
import type { PaintSurface } from './surface'
import { uid } from './id'

/**
 * Typed text on a page.
 *
 * A text box is not a second kind of page content: it is a `Stroke` that carries a `TextRun`
 * plus two points — the left end of the first line's baseline and the same baseline a text
 * width to the right. The pair fixes the box's position and angle (a rotate grip turns the
 * text like anything else), the stroke's `width` is the font size (so a resize scales it),
 * and the text itself is measured at draw time, so no cached geometry can go stale. Undo,
 * copy/paste, erase, marquee select, thumbnails and both exports treat text exactly as they
 * treat ink, because to them it *is* a stroke.
 *
 * Text that is wrapped or laid out like a word processor is deliberately not here: a box is
 * as wide as its longest line, which is what a handwritten page wants.
 */

export const FONT_STACKS: Record<TextFont, string> = {
  sans: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  serif: "Georgia, 'Iowan Old Style', 'Times New Roman', Times, serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
}

export const TEXT_FONTS: Array<{ id: TextFont; label: string }> = [
  { id: 'sans', label: 'Sans' },
  { id: 'serif', label: 'Serif' },
  { id: 'mono', label: 'Mono' },
]

/** Line spacing as a multiple of the font size. */
export const TEXT_LINE_HEIGHT = 1.32

/** The size a fresh text box starts at, in page units. */
export const DEFAULT_TEXT_SIZE = 20

/** Bounds for an empty box while it is being typed into: wide enough to hit, tall enough to see. */
const EMPTY_BOX_W = 8

export interface TextLayout {
  lines: string[]
  /** CSS font shorthand */
  font: string
  /** font size in page units */
  size: number
  lineHeight: number
  /** rotation of the baseline, radians */
  angle: number
  origin: Point
  /** width of the widest line */
  width: number
  ascent: number
  descent: number
}

let measureCtx: CanvasRenderingContext2D | null = null

function measurer(): CanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx
  const canvas = document.createElement('canvas')
  canvas.width = 8
  canvas.height = 8
  measureCtx = canvas.getContext('2d')
  return measureCtx
}

export function cssFont(font: TextFont, size: number): string {
  return `${size}px ${FONT_STACKS[font] ?? FONT_STACKS.sans}`
}

export interface TextSize {
  lines: string[]
  /** width of the longest line, page units */
  width: number
  ascent: number
  descent: number
  lineHeight: number
}

/** Measure a run of text at a size. Empty content still measures (as a caret-width box). */
export function measureText(content: string, font: TextFont, size: number): TextSize {
  const lines = content.split('\n')
  const ctx = measurer()
  const lineHeight = size * TEXT_LINE_HEIGHT
  if (!ctx) {
    // no canvas (never in a browser, but stay honest): a character-count estimate
    const width = Math.max(EMPTY_BOX_W, ...lines.map((l) => l.length * size * 0.55))
    return { lines, width, ascent: size * 0.8, descent: size * 0.25, lineHeight }
  }
  ctx.font = cssFont(font, size)
  let width = 0
  for (const line of lines) width = Math.max(width, ctx.measureText(line || ' ').width)
  const probe = ctx.measureText('Hg')
  const ascent = probe.actualBoundingBoxAscent || size * 0.8
  const descent = probe.actualBoundingBoxDescent || size * 0.25
  return { lines, width: Math.max(width, EMPTY_BOX_W), ascent, descent, lineHeight }
}

const layoutCache = new WeakMap<Stroke, TextLayout>()

/** The layout a text stroke draws from, re-measured only when the stroke object changes. */
export function textLayout(s: Stroke): TextLayout | null {
  if (!s.text) return null
  const cached = layoutCache.get(s)
  if (cached) return cached
  const a = s.points[0] ?? { x: 0, y: 0, w: 1 }
  const b = s.points[1] ?? { x: a.x + 1, y: a.y, w: 1 }
  const size = Math.max(2, s.width)
  const font = s.text.font
  const m = measureText(s.text.content, font, size)
  const layout: TextLayout = {
    lines: m.lines,
    font: cssFont(font, size),
    size,
    lineHeight: m.lineHeight,
    angle: Math.atan2(b.y - a.y, b.x - a.x),
    origin: { x: a.x, y: a.y, w: 1 },
    width: m.width,
    ascent: m.ascent,
    descent: m.descent,
  }
  layoutCache.set(s, layout)
  return layout
}

function rotatePoint(x: number, y: number, cos: number, sin: number): { x: number; y: number } {
  return { x: x * cos - y * sin, y: x * sin + y * cos }
}

/** The four corners of the box the text occupies, in page units, clockwise from the origin. */
export function textCorners(s: Stroke): Point[] | null {
  const l = textLayout(s)
  if (!l) return null
  const cos = Math.cos(l.angle)
  const sin = Math.sin(l.angle)
  const top = -l.ascent
  const bottom = (l.lines.length - 1) * l.lineHeight + l.descent
  const local: Array<[number, number]> = [
    [0, top],
    [l.width, top],
    [l.width, bottom],
    [0, bottom],
  ]
  return local.map(([x, y]) => {
    const r = rotatePoint(x, y, cos, sin)
    return { x: l.origin.x + r.x, y: l.origin.y + r.y, w: 1 }
  })
}

export function textBounds(s: Stroke): Bounds | null {
  const corners = textCorners(s)
  if (!corners?.length) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const c of corners) {
    if (c.x < minX) minX = c.x
    if (c.y < minY) minY = c.y
    if (c.x > maxX) maxX = c.x
    if (c.y > maxY) maxY = c.y
  }
  return { minX, minY, maxX, maxY }
}

/** Is this point inside the text's box (or within `radius` of it)? */
export function textHit(s: Stroke, x: number, y: number, radius: number): boolean {
  const l = textLayout(s)
  if (!l) return false
  const corners = textCorners(s)
  if (!corners) return false
  // into the box's own frame: rotate the offset from the origin back by -angle
  const cos = Math.cos(-l.angle)
  const sin = Math.sin(-l.angle)
  const r = rotatePoint(x - l.origin.x, y - l.origin.y, cos, sin)
  const top = -l.ascent
  const bottom = (l.lines.length - 1) * l.lineHeight + l.descent
  const pad = radius
  return r.x >= -pad && r.x <= l.width + pad && r.y >= top - pad && r.y <= bottom + pad
}

/**
 * Draw a text box. Assumes the context is in page units; the caller's transform handles
 * zoom and device pixels, so the text is crisp at every scale and exports at any size.
 *
 * The context is a `PaintSurface` rather than a canvas: the exported PDF draws the same words
 * with the same layout, as real text a reader can select and search.
 */
export function drawTextStroke(ctx: PaintSurface, s: Stroke): void {
  const l = textLayout(s)
  if (!l) return
  ctx.save()
  ctx.translate(l.origin.x, l.origin.y)
  ctx.rotate(l.angle)
  ctx.font = l.font
  ctx.fillStyle = s.color
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  for (let i = 0; i < l.lines.length; i++) {
    if (!l.lines[i]) continue
    ctx.fillText(l.lines[i], 0, i * l.lineHeight)
  }
  ctx.restore()
}

/** A fresh text box whose baseline starts at (x, y) and whose content is empty. */
export function textStrokeAt(
  x: number,
  y: number,
  opts: { color: string; size: number; font: TextFont },
): Stroke {
  const m = measureText('', opts.font, opts.size)
  return {
    id: uid('s_'),
    tool: 'pen',
    color: opts.color,
    width: opts.size,
    // the second point is the baseline a measured width to the right: it carries the angle
    points: [
      { x, y, w: 1 },
      { x: x + m.width, y, w: 1 },
    ],
    text: { content: '', font: opts.font },
  }
}

/** The same box with different words: geometry re-measured, id and angle kept. */
export function withTextContent(s: Stroke, content: string): Stroke {
  const run: TextRun = { content, font: s.text?.font ?? 'sans' }
  const angle = textLayout(s)?.angle ?? 0
  const m = measureText(content, run.font, s.width)
  const a = s.points[0] ?? { x: 0, y: 0, w: 1 }
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return {
    ...s,
    text: run,
    points: [
      { ...a, w: 1 },
      { x: a.x + m.width * cos, y: a.y + m.width * sin, w: 1 },
    ],
  }
}

/** The same box in another font, or at another size (used by the Text tool's options). */
export function restyleText(s: Stroke, patch: { font?: TextFont; size?: number; color?: string }): Stroke {
  const run: TextRun = { content: s.text?.content ?? '', font: patch.font ?? s.text?.font ?? 'sans' }
  const size = patch.size ?? s.width
  const angle = textLayout(s)?.angle ?? 0
  const a = s.points[0] ?? { x: 0, y: 0, w: 1 }
  const m = measureText(run.content, run.font, size)
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return {
    ...s,
    color: patch.color ?? s.color,
    width: size,
    text: run,
    points: [
      { ...a, w: 1 },
      { x: a.x + m.width * cos, y: a.y + m.width * sin, w: 1 },
    ],
  }
}

/** Does this stroke hold no words at all? (An empty box left on a page is not content.) */
export function isEmptyText(s: Stroke): boolean {
  return !s.text || !s.text.content.trim()
}
