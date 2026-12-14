/**
 * The drawing contract the renderers share.
 *
 * A page is painted in two places: on the screen, on a canvas, and in the exported PDF, where
 * the same drawing calls are written out as PDF operators instead of pixels. Both answer to
 * the interface below, so the paper, the ruled lines and the typed words are drawn by *one*
 * piece of code — the screen and the export cannot drift apart, because there is only one
 * drawing to drift from.
 *
 * The ink itself is not here: a pen stroke is a filled shape (the ribbon and its round caps),
 * and a shape is drawn by handing over that geometry — see `StrokePolygon` and `ink/render.ts`.
 */

/** A point in page units. */
export interface Pt {
  x: number
  y: number
}

/**
 * A stroke's ink as one shape: the ribbon's outline (a closed loop) and the round caps and
 * corner discs that finish it. The canvas builds a `Path2D` from it; the PDF writer writes the
 * same loops out as vector paths.
 */
export interface StrokePolygon {
  /** the ribbon's two edges, walked out and back: a closed loop */
  outline: Pt[]
  /** the round caps and corner discs, each a circle of its own radius */
  caps: { x: number; y: number; r: number }[]
}

/** The slice of a 2D context the renderers actually use. */
export interface PaintSurface {
  /* state */
  save(): void
  restore(): void
  translate(x: number, y: number): void
  rotate(angle: number): void

  /* paths */
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void
  arc(x: number, y: number, r: number, start: number, end: number, ccw?: boolean): void
  rect(x: number, y: number, w: number, h: number): void
  closePath(): void

  /* painting */
  fill(): void
  stroke(): void
  fillRect(x: number, y: number, w: number, h: number): void
  clip(): void

  /* text */
  fillText(text: string, x: number, y: number): void
  measureText(text: string): { width: number }

  /* style */
  fillStyle: string | CanvasGradient | CanvasPattern
  strokeStyle: string | CanvasGradient | CanvasPattern
  lineWidth: number
  lineCap: CanvasLineCap
  lineJoin: CanvasLineJoin
  globalAlpha: number
  globalCompositeOperation: GlobalCompositeOperation
  font: string
  textAlign: CanvasTextAlign
  textBaseline: CanvasTextBaseline
}
