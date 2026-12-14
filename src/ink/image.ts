import type { Stroke } from '../types'
import { getImage } from '../store/db'
import { uid } from './id'

/**
 * Pictures glued to the page.
 *
 * A picture is a stroke — the same object as a line of ink — and that is the whole trick behind
 * it: the selection box and its grips, the move and transform operations, the eraser, undo and
 * redo, copy and paste, the marquee, the thumbnails and both exports already work on strokes,
 * so a picture gets every one of them without a parallel model of its own that could drift out
 * of step with the ink around it. `Stroke.picture` is what tells a picture apart, and the
 * points carry its shape: `points[0]` is the picture's top-left corner, `points[1]` its
 * top-right and `points[2]` its bottom-left. Three corners place any parallelogram, so a
 * one-axis resize, a shear or a mirror is carried exactly by the points themselves.
 *
 * The bitmap is not in the page record: it lives in the `images` store under `picture.fileId`
 * and is decoded once per session into the cache below. A page's pictures are loaded when the
 * page is opened and painted from that cache by the ordinary ink renderer; until a bitmap
 * arrives its frame is drawn instead, so a picture that is still loading — or whose file is
 * gone — is never a hole in the page.
 */

/** How much of the page a freshly placed picture may take up, before it is resized by hand. */
const PICTURE_FIT = 0.7

/** A corner or a size in page units (a stroke point's `w` has no meaning for a picture). */
export interface Pt {
  x: number
  y: number
}

export interface PicturePlacement {
  x: number
  y: number
  w: number
  h: number
}

/** The four corners of a picture: top-left, top-right, bottom-right, bottom-left. */
export function pictureCorners(s: Stroke): [Pt, Pt, Pt, Pt] | null {
  const [p0, p1, p2] = s.points
  if (!s.picture || !p0 || !p1 || !p2) return null
  return [p0, p1, { x: p1.x + p2.x - p0.x, y: p1.y + p2.y - p0.y }, p2]
}

/** The box a picture covers: what the selection box and every other bounds are built from. */
export function pictureBounds(s: Stroke): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const c = pictureCorners(s)
  if (!c) return null
  let minX = c[0].x
  let minY = c[0].y
  let maxX = c[0].x
  let maxY = c[0].y
  for (const p of c) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  return { minX, minY, maxX, maxY }
}

/**
 * Whether a point (page units) lands on the picture, within `radius` of it. The point is taken
 * into the picture's own frame by inverting its two edges, which is exact for any
 * parallelogram — rotated, stretched or mirrored — and needs no per-corner special cases.
 */
export function pictureHit(s: Stroke, x: number, y: number, radius = 0): boolean {
  const c = pictureCorners(s)
  if (!c) return false
  const [p0, p1, , p2] = c
  const ax = p1.x - p0.x
  const ay = p1.y - p0.y
  const bx = p2.x - p0.x
  const by = p2.y - p0.y
  const det = ax * by - ay * bx
  const la = Math.hypot(ax, ay)
  const lb = Math.hypot(bx, by)
  if (!det || !la || !lb) return false
  const dx = x - p0.x
  const dy = y - p0.y
  const u = (dx * by - dy * bx) / det
  const v = (ax * dy - ay * dx) / det
  const pu = radius / la
  const pv = radius / lb
  return u >= -pu && u <= 1 + pu && v >= -pv && v <= 1 + pv
}

/** Where a picture of this size lands on a page this big: centred, whole, never blown up. */
export function pictureFit(naturalW: number, naturalH: number, pageW: number, pageH: number): PicturePlacement {
  const k = Math.min(1, (pageW * PICTURE_FIT) / naturalW, (pageH * PICTURE_FIT) / naturalH)
  const w = naturalW * k
  const h = naturalH * k
  return { x: (pageW - w) / 2, y: (pageH - h) / 2, w, h }
}

/** A new picture stroke, placed on the page and ready for the select tool's grips. */
export function pictureStroke(o: {
  fileId: string
  naturalW: number
  naturalH: number
  pageW: number
  pageH: number
}): Stroke {
  const fit = pictureFit(o.naturalW, o.naturalH, o.pageW, o.pageH)
  return {
    id: uid('s_'),
    tool: 'pen',
    color: '#1a1a1e',
    width: fit.h,
    points: [
      { x: fit.x, y: fit.y, w: 1 },
      { x: fit.x + fit.w, y: fit.y, w: 1 },
      { x: fit.x, y: fit.y + fit.h, w: 1 },
    ],
    picture: { fileId: o.fileId, naturalW: o.naturalW, naturalH: o.naturalH },
  }
}

/* ------------------------------ the decoded bitmaps ------------------------------ */

const bitmaps = new Map<string, ImageBitmap>()
/**
 * A small copy of each picture, for drawing while it is being dragged. A photograph is far
 * bigger than the box it sits in, and scaling the whole of it on every frame of a drag is
 * what makes moving a picture stutter; the small copy is the same shape at a fraction of the
 * reading, and the sharp one takes over the moment the drag ends.
 */
const previews = new Map<string, ImageBitmap>()
const PREVIEW_MAX_PX = 360
const loading = new Map<string, Promise<void>>()

/** The decoded bitmap for a stored picture, if it is in hand. */
export function pictureBitmap(fileId: string): ImageBitmap | undefined {
  return bitmaps.get(fileId)
}

/** The small copy of a picture, for drawing while it moves. */
export function picturePreview(fileId: string): ImageBitmap | undefined {
  return previews.get(fileId)
}

/** A small copy of a picture, made once so that a drag never has to. */
async function makePreview(fileId: string, bmp: ImageBitmap): Promise<void> {
  const k = Math.min(1, PREVIEW_MAX_PX / Math.max(bmp.width, bmp.height))
  if (k >= 1) return
  try {
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bmp.width * k))
    canvas.height = Math.max(1, Math.round(bmp.height * k))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)
    previews.set(fileId, await createImageBitmap(canvas))
  } catch {
    /* no preview: the picture is drawn at its own size, a little heavier while it moves */
  }
}

/** Hand a freshly decoded bitmap to the cache (the insert path already has one). */
export function setPictureBitmap(fileId: string, bmp: ImageBitmap): void {
  bitmaps.set(fileId, bmp)
  void makePreview(fileId, bmp)
}

/** Decode a stored picture. */
export function decodePicture(data: ArrayBuffer, mime: string): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([data], { type: mime }))
}

/** Bring one picture into the cache; false if it was already there. */
export async function loadPicture(fileId: string): Promise<boolean> {
  if (bitmaps.has(fileId)) return false
  const pending = loading.get(fileId)
  if (pending) {
    await pending
    return false
  }
  const p = (async () => {
    const rec = await getImage(fileId)
    if (!rec?.data) return
    try {
      const bmp = await decodePicture(rec.data, rec.mime)
      bitmaps.set(fileId, bmp)
      void makePreview(fileId, bmp)
    } catch {
      // a file that will not decode is left out; its frame still shows where it belongs
    }
  })()
  loading.set(fileId, p)
  try {
    await p
  } finally {
    loading.delete(fileId)
  }
  return bitmaps.has(fileId)
}

/** Bring in whatever a page's pictures need, and say whether anything new arrived. */
export async function ensurePictures(strokes: Stroke[]): Promise<boolean> {
  const ids = [...new Set(strokes.map((s) => s.picture?.fileId).filter((id): id is string => !!id))]
  const missing = ids.filter((id) => !bitmaps.has(id))
  if (!missing.length) return false
  await Promise.all(missing.map((id) => loadPicture(id)))
  return missing.some((id) => bitmaps.has(id))
}

/* --------------------------------- painting --------------------------------- */

/** Draw a picture stroke: the bitmap inside its parallelogram, or its frame while it loads. */
export function drawPictureStroke(ctx: CanvasRenderingContext2D, s: Stroke, lowRes = false): void {
  const c = pictureCorners(s)
  if (!c) return
  const [p0, p1, p3, p2] = c
  const fileId = s.picture?.fileId
  const bmp = fileId ? (lowRes ? previews.get(fileId) ?? bitmaps.get(fileId) : bitmaps.get(fileId)) : undefined
  ctx.save()
  // The ink passes leave their own state behind — multiply, filters, alpha — and a picture is
  // opaque pixels: none of it may leak in, or a highlighter drawn before it tints it.
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
  if (bmp) {
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.transform(p1.x - p0.x, p1.y - p0.y, p2.x - p0.x, p2.y - p0.y, p0.x, p0.y)
    ctx.drawImage(bmp, 0, 0, 1, 1)
  } else {
    ctx.beginPath()
    ctx.moveTo(p0.x, p0.y)
    ctx.lineTo(p1.x, p1.y)
    ctx.lineTo(p3.x, p3.y)
    ctx.lineTo(p2.x, p2.y)
    ctx.closePath()
    ctx.fillStyle = '#eef0f6'
    ctx.fill()
    ctx.strokeStyle = '#c3cad9'
    ctx.lineWidth = 1.5
    ctx.setLineDash([7, 5])
    ctx.stroke()
  }
  ctx.restore()
}
