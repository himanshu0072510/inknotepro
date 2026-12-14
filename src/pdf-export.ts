// A page, as a PDF.
//
// The export draws the page the way the reader sees it — the paper, the ruled lines, the ink,
// the words, the pictures — and hands the drawing to the writer, which writes it out as PDF
// operators. The ink is real geometry and the words are real text, so the file stays sharp
// at any zoom and can be searched; a document's own page and a photograph are carried as
// images, because that is what an image is for.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { ImageFileRecord, NotebookMeta, Page, Stroke } from './types'
import { pageDims } from './paper'
import {
  HIGHLIGHTER_ALPHA,
  backgroundRgb,
  penPolygon,
  paintTemplate,
  strokeGeometry,
  traceMidpointPath,
} from './ink/render'
import { drawTextStroke, textLayout } from './ink/text'
import { pictureCorners } from './ink/image'
import { NIB_PROFILES } from './ink/nib'
import { getImage } from './store/db'
import { PdfRecorder } from './pdf-canvas'
import { pdfNum, writePdf, type PdfImageInput, type PdfPageInput } from './pdf-write'

/** Page units are 1/96 inch and PDF points are 1/72 inch. */
const UNIT = 0.75

/**
 * One page of the export: the paper, then everything drawn on it.
 */
export async function buildPdfPage(
  page: Page,
  meta: NotebookMeta,
  pdf: PDFDocumentProxy | null,
): Promise<PdfPageInput> {
  const { w, h } = pageDims(page, meta)
  const rec = new PdfRecorder()

  if (pdf && page.pdfPageIndex !== undefined) {
    // a document's own page is carried as a picture: its own marks are not ours to draw
    const bg = await backgroundRgb(w, h, page.template, pdf, page.pdfPageIndex, 2, page.color ?? meta.color, page.pdfRotate ?? 0)
    if (bg) {
      const name = rec.addImage(bg)
      // the picture's unit square, turned over so its first row is the top of the page
      rec.ops.push(`q ${pdfNum(w)} 0 0 ${pdfNum(-h)} 0 ${pdfNum(h)} cm /${name} Do Q`)
    }
  } else {
    // a blank sheet: the paper and its rules are drawn, not photographed
    paintTemplate(rec, w, h, page.template, page.color ?? meta.color)
  }

  for (const s of page.strokes) await paintStroke(rec, s)

  return {
    ptWidth: w * UNIT,
    ptHeight: h * UNIT,
    ops: rec.ops.join('\n'),
    images: rec.images,
    states: rec.states,
  }
}

/**
 * The whole notebook as one PDF. Every page is built and written in turn, so a long notebook
 * never has to sit in memory twice.
 */
export async function notebookPdf(
  pages: Page[],
  meta: NotebookMeta,
  pdf: PDFDocumentProxy | null,
  onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
  async function* pageInputs(): AsyncGenerator<PdfPageInput> {
    for (let i = 0; i < pages.length; i++) {
      yield await buildPdfPage(pages[i], meta, pdf)
      if (i + 1 < pages.length) onProgress?.(i + 1, pages.length)
    }
  }
  return writePdf(pageInputs())
}

/* --------------------------------- the ink -------------------------------- */

/** One stroke, drawn the way the page draws it. */
async function paintStroke(rec: PdfRecorder, s: Stroke): Promise<void> {
  if (s.picture) {
    await paintPicture(rec, s)
    return
  }
  if (s.text) {
    paintText(rec, s)
    return
  }
  if (!s.points.length) return
  const pts = strokeGeometry(s)
  rec.save()
  if (s.tool === 'highlighter') {
    rec.globalCompositeOperation = 'multiply'
    rec.globalAlpha = HIGHLIGHTER_ALPHA
    rec.strokeStyle = s.color
    rec.lineCap = 'round'
    rec.lineJoin = 'round'
    rec.lineWidth = s.width
    traceMidpointPath(rec, pts)
    rec.stroke()
    rec.restore()
    return
  }
  const nib = NIB_PROFILES[s.pen ?? 'ballpoint']
  rec.fillStyle = s.color
  rec.globalAlpha = nib.ink.alpha
  // the soft halo and the wet edge a brush or a gel leaves are blurs, and a PDF has no blur:
  // what is written out is the line itself, at the nib's own opacity.
  rec.fillPolygon(penPolygon(pts, s.width * nib.scale, { sharp: !!s.shape }))
  rec.restore()
}

/** A typed box, as text a reader can select, copy and search. */
function paintText(rec: PdfRecorder, s: Stroke): void {
  const layout = textLayout(s)
  if (!layout) return
  // the exported face is not the face the page was laid out in: the words are stretched to
  // the width they were given, so the text sits in its box
  rec.textScale = rec.blockScale(layout.lines, layout.font)
  drawTextStroke(rec, s)
  rec.textScale = null
}

/** A picture, carried as an image and placed where it sits on the page. */
async function paintPicture(rec: PdfRecorder, s: Stroke): Promise<void> {
  const corners = pictureCorners(s)
  if (!corners || !s.picture) return
  const [p0, p1, p3, p2] = corners
  const stored = await getImage(s.picture.fileId)
  const placed = Math.max(Math.hypot(p1.x - p0.x, p1.y - p0.y), Math.hypot(p2.x - p0.x, p2.y - p0.y))
  const image = stored ? await pictureImage(stored, placed) : null
  if (!image) {
    // the file is gone: the frame is drawn in its place, as the page draws it
    rec.save()
    rec.fillStyle = '#eef0f6'
    rec.beginPath()
    rec.moveTo(p0.x, p0.y)
    rec.lineTo(p1.x, p1.y)
    rec.lineTo(p3.x, p3.y)
    rec.lineTo(p2.x, p2.y)
    rec.closePath()
    rec.fill()
    rec.strokeStyle = '#c3cad9'
    rec.lineWidth = 1.5
    rec.setLineDash([7, 5])
    rec.stroke()
    rec.restore()
    return
  }
  const name = rec.addImage(image)
  // the picture's parallelogram: its bottom-left corner at the origin, its two edges along
  // the page's own axes
  rec.ops.push(
    `q ${pdfNum(p3.x - p2.x)} ${pdfNum(p3.y - p2.y)} ${pdfNum(p0.x - p2.x)} ${pdfNum(p0.y - p2.y)} ` +
      `${pdfNum(p2.x)} ${pdfNum(p2.y)} cm /${name} Do Q`,
  )
}

/* -------------------------------- pictures -------------------------------- */

/**
 * The image behind a picture stroke. A JPEG is carried as it is — no re-encoding, no second
 * copy of the photograph — and anything else is decoded, so that what may be seen through it
 * can be carried with it.
 */
async function pictureImage(stored: ImageFileRecord, placedUnits: number): Promise<Omit<PdfImageInput, 'name'> | null> {
  const bytes = new Uint8Array(stored.data)
  if (stored.mime === 'image/jpeg' || stored.mime === 'image/jpg') {
    const size = jpegSize(bytes)
    if (size) {
      return {
        width: size.width,
        height: size.height,
        jpeg: bytes,
        colorSpace: size.components === 1 ? 'DeviceGray' : size.components === 4 ? 'DeviceCMYK' : 'DeviceRGB',
      }
    }
  }
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: stored.mime || 'image/png' }))
  } catch {
    return null
  }
  // a picture is not blown up past the page it sits on: twice the size it is placed at is
  // already more than any reader can see
  const cap = Math.max(64, Math.round(placedUnits * 2))
  const k = Math.min(1, cap / Math.max(bitmap.width, bitmap.height))
  const w = Math.max(1, Math.round(bitmap.width * k))
  const h = Math.max(1, Math.round(bitmap.height * k))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(bitmap, 0, 0, w, h)
  bitmap.close()
  const { data } = ctx.getImageData(0, 0, w, h)
  const rgb = new Uint8Array(w * h * 3)
  let alpha: Uint8Array | null = null
  for (let i = 0, j = 0, p = 0; i < data.length; i += 4, j += 3, p++) {
    rgb[j] = data[i]
    rgb[j + 1] = data[i + 1]
    rgb[j + 2] = data[i + 2]
    if (data[i + 3] < 255) {
      if (!alpha) {
        alpha = new Uint8Array(w * h)
        for (let q = 0; q < p; q++) alpha[q] = 255
      }
      alpha[p] = data[i + 3]
    }
  }
  return { width: w, height: h, rgb, alpha: alpha ?? undefined }
}

/** The size and the colour depth of a JPEG, read from its own header. */
function jpegSize(data: Uint8Array): { width: number; height: number; components: number } | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null
  let i = 2
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) {
      i++
      continue
    }
    const marker = data[i + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    const len = (data[i + 2] << 8) | data[i + 3]
    // the frame headers: C0..CF, apart from the ones that are not frames
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: (data[i + 5] << 8) | data[i + 6],
        width: (data[i + 7] << 8) | data[i + 8],
        components: data[i + 9],
      }
    }
    i += 2 + len
  }
  return null
}
