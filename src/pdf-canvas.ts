// Drawing a page into a PDF.
//
// The renderers draw a page with ordinary canvas calls: `paintTemplate` rules the paper,
// `drawTextStroke` sets the words, the highlighter strokes a line. This recorder answers the
// same calls and writes them out as PDF operators instead of pixels, so the export is the same
// drawing — not a picture of one.
//
// The page is drawn in *page units* (1/96 inch, y downwards, as on the screen). The writer
// wraps the content stream in the page's own transform, which turns page units into PDF
// points and flips the page over so that its top-left corner is the top-left corner of the
// sheet. Two things need to know about that flip: the text, which is set right side up
// again, and the pictures, whose rows run the other way.

import type { PaintSurface, StrokePolygon } from './ink/surface'
import { pdfNum, type PdfGraphicsState, type PdfImageInput } from './pdf-write'

/** A colour, with the alpha it carries. The components run 0..1, as a PDF wants them. */
interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

/** One step of a path. */
type Seg =
  | { t: 'm'; x: number; y: number }
  | { t: 'l'; x: number; y: number }
  | { t: 'c'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { t: 'h' }

/** The style a `save()` puts aside and a `restore()` brings back. */
interface Style {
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
  textScale: number | null
}

/* --------------------------------- colours --------------------------------- */

/** The colour a style asks for; a gradient or a pattern has no vector answer, so the last
 *  plain colour is kept instead.
 *
 *  A canvas counts colour in bytes, 0..255; a PDF counts it in fractions, 0..1. The bytes
 *  are turned into fractions here, because a PDF that is handed 26 for a colour reads it as
 *  26 — and paints the ink white. */
function parseColour(css: string): Rgba {
  const s = css.trim()
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1
      return { r: r / 255, g: g / 255, b: b / 255, a }
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
      return { r: r / 255, g: g / 255, b: b / 255, a }
    }
  }
  const m = /^rgba?\(([^)]+)\)$/i.exec(s)
  if (m) {
    const parts = m[1].split(',').map((p) => parseFloat(p.trim()))
    return {
      r: (parts[0] || 0) / 255,
      g: (parts[1] || 0) / 255,
      b: (parts[2] || 0) / 255,
      a: parts.length > 3 ? parts[3] ?? 1 : 1,
    }
  }
  if (s === 'white') return { r: 1, g: 1, b: 1, a: 1 }
  if (s === 'black') return { r: 0, g: 0, b: 0, a: 1 }
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  return { r: 0, g: 0, b: 0, a: 1 }
}

/* ---------------------------------- fonts ---------------------------------- */

/** The size and the family of a CSS font shorthand. */
function parseFont(css: string): { size: number; family: string } {
  const m = /(\d+(?:\.\d+)?)px/.exec(css)
  if (!m) return { size: 10, family: css }
  return { size: parseFloat(m[1]), family: css.slice(m.index + m[0].length).replace(/^[\s,]+/, '') }
}

/**
 * The face a font stack is written with in the PDF. The standard faces stand in for the
 * system ones: a document has to carry its words in a face every reader has, and Helvetica,
 * Times and Courier are the three everybody has.
 */
function standardFace(family: string): { name: string; css: string } {
  const f = family.toLowerCase()
  if (f.includes('mono')) return { name: 'F3', css: 'Courier, "Courier New", monospace' }
  if (f.includes('sans-serif')) return { name: 'F1', css: 'Helvetica, Arial, sans-serif' }
  if (f.includes('serif') || f.includes('times') || f.includes('georgia')) {
    return { name: 'F2', css: '"Times New Roman", Times, serif' }
  }
  return { name: 'F1', css: 'Helvetica, Arial, sans-serif' }
}

/** The characters a PDF's standard encoding carries that are not plain ASCII. */
const WIN_ANSI: Record<string, number> = {
  '€': 0x80,
  '…': 0x85,
  '†': 0x86,
  '‡': 0x87,
  '•': 0x95,
  '–': 0x96,
  '—': 0x97,
  '‘': 0x91,
  '’': 0x92,
  '“': 0x93,
  '”': 0x94,
  '‹': 0x8b,
  '›': 0x9b,
  '™': 0x99,
  '©': 0xa9,
  '®': 0xae,
  '°': 0xb0,
  '±': 0xb1,
  '£': 0xa3,
  '¥': 0xa5,
  '¢': 0xa2,
  '§': 0xa7,
  '¶': 0xb6,
  '·': 0xb7,
  '½': 0xbd,
  '¼': 0xbc,
  '¾': 0xbe,
  '×': 0xd7,
  '÷': 0xf7,
}

/** A string as a PDF literal: the characters the encoding has, escaped. */
function pdfString(text: string): string {
  let out = ''
  for (const ch of text) {
    let code = WIN_ANSI[ch] ?? (ch.codePointAt(0) ?? 63)
    if (code > 255) code = 63
    if (code < 32) code = 32
    const ch2 = String.fromCharCode(code)
    if (ch2 === '(' || ch2 === ')' || ch2 === '\\') out += '\\' + ch2
    else out += ch2
  }
  return out
}

/** A colour component, written with enough precision to keep the ink the colour it was. */
const pdfColor = (v: number): string => {
  const s = v.toFixed(3)
  return s.replace(/\.?0+$/, '') || '0'
}

/* -------------------------------- measuring -------------------------------- */

let measureCtx: CanvasRenderingContext2D | null = null

function measurer(): CanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx
  const canvas = document.createElement('canvas')
  canvas.width = 8
  canvas.height = 8
  measureCtx = canvas.getContext('2d')
  return measureCtx
}

/* -------------------------------- recorder --------------------------------- */

/**
 * A page, drawn as PDF operators.
 *
 * The recorder keeps the drawing calls in the order they were made and writes them out as
 * they come: the paper as fills and lines, the ink as filled paths, the words as real text.
 */
export class PdfRecorder implements PaintSurface {
  /** the content stream so far, in page units */
  readonly ops: string[] = []
  /** the images the page draws */
  readonly images: PdfImageInput[] = []
  /** the graphics states the page names, by the name the content stream uses */
  readonly states = new Map<string, PdfGraphicsState>()

  fillStyle: Style['fillStyle'] = '#000000'
  strokeStyle: Style['strokeStyle'] = '#000000'
  lineWidth = 1
  lineCap: CanvasLineCap = 'butt'
  lineJoin: CanvasLineJoin = 'miter'
  globalAlpha = 1
  globalCompositeOperation: GlobalCompositeOperation = 'source-over'
  font = '10px sans-serif'
  textAlign: CanvasTextAlign = 'start'
  textBaseline: CanvasTextBaseline = 'alphabetic'
  /**
   * The horizontal scale the words are drawn at, when the caller knows it: the exported face
   * is not the face the page was laid out in, so the text is squeezed or stretched to the
   * width it was given.
   */
  textScale: number | null = null

  private path: Seg[] = []
  private current = false
  private stack: Style[] = []
  private stateNames = new Map<string, string>()
  private lastFill: Rgba = { r: 0, g: 0, b: 0, a: 1 }
  private lastStroke: Rgba = { r: 0, g: 0, b: 0, a: 1 }

  /* -------------------------------- state -------------------------------- */

  save(): void {
    this.ops.push('q')
    this.stack.push({
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      lineWidth: this.lineWidth,
      lineCap: this.lineCap,
      lineJoin: this.lineJoin,
      globalAlpha: this.globalAlpha,
      globalCompositeOperation: this.globalCompositeOperation,
      font: this.font,
      textAlign: this.textAlign,
      textBaseline: this.textBaseline,
      textScale: this.textScale,
    })
  }

  restore(): void {
    this.ops.push('Q')
    const s = this.stack.pop()
    if (!s) return
    this.fillStyle = s.fillStyle
    this.strokeStyle = s.strokeStyle
    this.lineWidth = s.lineWidth
    this.lineCap = s.lineCap
    this.lineJoin = s.lineJoin
    this.globalAlpha = s.globalAlpha
    this.globalCompositeOperation = s.globalCompositeOperation
    this.font = s.font
    this.textAlign = s.textAlign
    this.textBaseline = s.textBaseline
    this.textScale = s.textScale
  }

  translate(x: number, y: number): void {
    this.ops.push(`1 0 0 1 ${pdfNum(x)} ${pdfNum(y)} cm`)
  }

  rotate(angle: number): void {
    const c = Math.cos(angle)
    const s = Math.sin(angle)
    this.ops.push(`${pdfNum(c)} ${pdfNum(s)} ${pdfNum(-s)} ${pdfNum(c)} 0 0 cm`)
  }

  /* -------------------------------- paths -------------------------------- */

  beginPath(): void {
    this.path = []
    this.current = false
  }

  moveTo(x: number, y: number): void {
    this.path.push({ t: 'm', x, y })
    this.current = true
  }

  lineTo(x: number, y: number): void {
    this.path.push({ t: 'l', x, y })
    this.current = true
  }

  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void {
    // a quadratic curve is a cubic one with its control points pulled in
    const from = this.lastPoint()
    this.path.push({
      t: 'c',
      x1: from.x + (2 / 3) * (cx - from.x),
      y1: from.y + (2 / 3) * (cy - from.y),
      x2: x + (2 / 3) * (cx - x),
      y2: y + (2 / 3) * (cy - y),
      x,
      y,
    })
    this.current = true
  }

  arc(x: number, y: number, r: number, start: number, end: number, ccw = false): void {
    const TAU = Math.PI * 2
    let sweep = end - start
    if (ccw) {
      if (sweep > 0) sweep -= TAU
      if (sweep < -TAU) sweep = -TAU
    } else {
      if (sweep < 0) sweep += TAU
      if (sweep > TAU) sweep = TAU
    }
    const sx = x + r * Math.cos(start)
    const sy = y + r * Math.sin(start)
    if (this.current) this.lineTo(sx, sy)
    else this.moveTo(sx, sy)
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2)))
    const step = sweep / steps
    let a = start
    for (let i = 0; i < steps; i++) {
      const b = a + step
      this.arcSegment(x, y, r, a, b)
      a = b
    }
  }

  /** One arc, as the cubic curves a PDF draws it with. */
  private arcSegment(cx: number, cy: number, r: number, a0: number, a1: number): void {
    const k = (4 / 3) * Math.tan((a1 - a0) / 4)
    const x0 = cx + r * Math.cos(a0)
    const y0 = cy + r * Math.sin(a0)
    const x1 = cx + r * Math.cos(a1)
    const y1 = cy + r * Math.sin(a1)
    this.path.push({
      t: 'c',
      x1: x0 - k * r * Math.sin(a0),
      y1: y0 + k * r * Math.cos(a0),
      x2: x1 + k * r * Math.sin(a1),
      y2: y1 - k * r * Math.cos(a1),
      x: x1,
      y: y1,
    })
    this.current = true
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.moveTo(x, y)
    this.lineTo(x + w, y)
    this.lineTo(x + w, y + h)
    this.lineTo(x, y + h)
    this.closePath()
  }

  closePath(): void {
    this.path.push({ t: 'h' })
  }

  /** The point the path is at: where a curve starts from. */
  private lastPoint(): { x: number; y: number } {
    for (let i = this.path.length - 1; i >= 0; i--) {
      const s = this.path[i]
      if (s.t === 'm' || s.t === 'l') return { x: s.x, y: s.y }
      if (s.t === 'c') return { x: s.x, y: s.y }
    }
    return { x: 0, y: 0 }
  }

  /* ------------------------------- painting ------------------------------- */

  fill(): void {
    if (!this.paintable()) return
    const c = this.fillColour()
    this.ops.push(this.stateOp(c.a))
    this.ops.push(`${pdfColor(c.r)} ${pdfColor(c.g)} ${pdfColor(c.b)} rg`)
    this.emitPath()
    this.ops.push('f')
  }

  stroke(): void {
    if (!this.paintable()) return
    const c = this.strokeColour()
    this.ops.push(this.stateOp(c.a))
    this.ops.push(`${pdfColor(c.r)} ${pdfColor(c.g)} ${pdfColor(c.b)} RG`)
    this.ops.push(`${pdfNum(this.lineWidth)} w`)
    this.ops.push(`${this.capOp()} J`)
    this.ops.push(`${this.joinOp()} j`)
    this.emitPath()
    this.ops.push('S')
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    if (!this.paintable()) return
    const c = this.fillColour()
    this.ops.push(this.stateOp(c.a))
    this.ops.push(`${pdfColor(c.r)} ${pdfColor(c.g)} ${pdfColor(c.b)} rg`)
    this.ops.push(`${pdfNum(x)} ${pdfNum(y)} ${pdfNum(w)} ${pdfNum(h)} re`)
    this.ops.push('f')
  }

  clip(): void {
    this.emitPath()
    this.ops.push('W n')
    // the clip ends the path, as it does in a PDF
    this.path = []
    this.current = false
  }

  /** A dashed line: the pattern a frame is drawn with, in page units. */
  setLineDash(segments: number[]): void {
    this.ops.push(`[${segments.map((s) => pdfNum(s)).join(' ')}] 0 d`)
  }

  /**
   * Fill a stroke's ink: the ribbon and its round caps as one shape.
   *
   * The caps wind the same way as the ribbon — with the nonzero fill rule an opposite
   * winding would cancel where a cap overlaps the ribbon, and punch a hole in the line.
   */
  fillPolygon(p: StrokePolygon): void {
    if (!this.paintable()) return
    const c = this.fillColour()
    this.ops.push(this.stateOp(c.a))
    this.ops.push(`${pdfColor(c.r)} ${pdfColor(c.g)} ${pdfColor(c.b)} rg`)
    // the ink is a shape of its own: the page's current path is left as it was
    const path = this.path
    const current = this.current
    this.path = []
    this.current = false
    const o = p.outline
    if (o.length) {
      this.moveTo(o[0].x, o[0].y)
      for (let i = 1; i < o.length; i++) this.lineTo(o[i].x, o[i].y)
      this.closePath()
    }
    for (const cap of p.caps) {
      // a circle, wound the way the canvas winds its caps
      this.moveTo(cap.x + cap.r, cap.y)
      this.arc(cap.x, cap.y, cap.r, 0, -Math.PI * 2, true)
    }
    this.emitPath()
    this.ops.push('f')
    this.path = path
    this.current = current
  }

  /**
   * Is this paint worth drawing? The graphite speckle is laid over the ink with `source-atop`,
   * which has no vector answer: the ink is already there, and the speckle is a texture on top
   * of it. It is left out rather than drawn wrongly.
   */
  private paintable(): boolean {
    return this.globalCompositeOperation !== 'source-atop'
  }

  private emitPath(): void {
    for (const s of this.path) {
      if (s.t === 'm') this.ops.push(`${pdfNum(s.x)} ${pdfNum(s.y)} m`)
      else if (s.t === 'l') this.ops.push(`${pdfNum(s.x)} ${pdfNum(s.y)} l`)
      else if (s.t === 'h') this.ops.push('h')
      else this.ops.push(`${pdfNum(s.x1)} ${pdfNum(s.y1)} ${pdfNum(s.x2)} ${pdfNum(s.y2)} ${pdfNum(s.x)} ${pdfNum(s.y)} c`)
    }
  }

  private fillColour(): Rgba {
    const c = typeof this.fillStyle === 'string' ? parseColour(this.fillStyle) : this.lastFill
    this.lastFill = c
    return c
  }

  private strokeColour(): Rgba {
    const c = typeof this.strokeStyle === 'string' ? parseColour(this.strokeStyle) : this.lastStroke
    this.lastStroke = c
    return c
  }

  /** The graphics state this paint needs: how transparent it is, and how it blends. */
  private stateOp(alpha: number): string {
    const a = Math.max(0, Math.min(1, alpha))
    // the PDF's own names for the two ways ink sits on paper: laid on top, or multiplied
    // into it, the way a highlighter bleeds into the sheet
    const blend = this.globalCompositeOperation === 'multiply' ? 'Multiply' : 'Normal'
    const key = `${a.toFixed(3)}|${blend}`
    let name = this.stateNames.get(key)
    if (!name) {
      name = `GSa${this.stateNames.size}`
      this.stateNames.set(key, name)
      this.states.set(name, { alpha: a, blend })
    }
    return `/${name} gs`
  }

  private capOp(): number {
    return this.lineCap === 'round' ? 1 : this.lineCap === 'square' ? 2 : 0
  }

  private joinOp(): number {
    return this.lineJoin === 'round' ? 1 : this.lineJoin === 'bevel' ? 2 : 0
  }

  /* --------------------------------- text --------------------------------- */

  fillText(text: string, x: number, y: number): void {
    if (!text) return
    if (!this.paintable()) return
    const { size, family } = parseFont(this.font)
    const face = standardFace(family)
    const scale = this.textScale ?? this.autoScale(text, size, face.css)
    const width = this.measureWith(this.font, text)
    let tx = x
    if (this.textAlign === 'center') tx = x - width / 2
    else if (this.textAlign === 'right' || this.textAlign === 'end') tx = x - width
    let ty = y
    if (this.textBaseline === 'middle') ty = y + 0.3 * size
    else if (this.textBaseline === 'top' || this.textBaseline === 'hanging') ty = y + 0.8 * size
    else if (this.textBaseline === 'bottom' || this.textBaseline === 'ideographic') ty = y - 0.2 * size
    const c = this.fillColour()
    this.ops.push(this.stateOp(c.a))
    this.ops.push(`${pdfColor(c.r)} ${pdfColor(c.g)} ${pdfColor(c.b)} rg`)
    this.ops.push('BT')
    this.ops.push(`/${face.name} ${pdfNum(size)} Tf`)
    this.ops.push(`${pdfNum(scale * 100)} Tz`)
    // the text matrix turns the page back the right way up, so the words are not mirrored
    this.ops.push(`1 0 0 -1 ${pdfNum(tx)} ${pdfNum(ty)} Tm`)
    this.ops.push(`(${pdfString(text)}) Tj`)
    this.ops.push('ET')
  }

  measureText(text: string): { width: number } {
    return { width: this.measureWith(this.font, text) }
  }

  private measureWith(font: string, text: string): number {
    const ctx = measurer()
    if (!ctx) return text.length * 5
    ctx.font = font
    return ctx.measureText(text).width
  }

  /**
   * The scale that keeps a block of words the width it was laid out at. The exported face is
   * not the face the page was drawn in, so the words are stretched (or squeezed) to the width
   * they were given — one scale for the whole block, so every line is set the same.
   */
  blockScale(lines: string[], font: string): number {
    const { size, family } = parseFont(font)
    const face = standardFace(family)
    let sys = 0
    let std = 0
    for (const line of lines) {
      const text = line || ' '
      sys = Math.max(sys, this.measureWith(font, text))
      std = Math.max(std, this.measureWith(`${size}px ${face.css}`, text))
    }
    return std > 0 ? sys / std : 1
  }

  /**
   * How far the exported face has to be stretched to be as wide as the face the page was laid
   * out in: the words keep the width they were given, whatever face carries them.
   */
  private autoScale(text: string, size: number, standardCss: string): number {
    const sys = this.measureWith(this.font, text)
    const std = this.measureWith(`${size}px ${standardCss}`, text)
    return std > 0 ? sys / std : 1
  }

  /* -------------------------------- images -------------------------------- */

  /** Put an image on the page and hand back the name the content stream refers to it by. */
  addImage(image: Omit<PdfImageInput, 'name'>): string {
    const name = `IMb${this.images.length}`
    this.images.push({ ...image, name })
    return name
  }
}
