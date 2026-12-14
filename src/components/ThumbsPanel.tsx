import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { Page } from '../types'
import { drawStrokes, paintPageBackground, paintTemplate } from '../ink/render'
import { ensurePictures } from '../ink/image'
import { pageDims } from '../paper'

/** Device px per thumbnail CSS px. A thumbnail is small, but the display is not: without this
 * a 100 px canvas is upscaled by the tablet's 2-2.5 DPR and reads as mush. */
const THUMB_DPR = Math.min(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, 2)

/** The block every page gets in the rail, in CSS px. Portrait pages are taller than wide and
 * landscape pages wider than tall, so a page is fitted inside the block and centred: mixed
 * paper keeps an even rhythm down the rail instead of a ragged one. */
const THUMB_BOX_W = 148
const THUMB_BOX_H = 132

function thumbFit(pageW: number, pageH: number): { w: number; h: number } {
  const k = Math.min(THUMB_BOX_W / pageW, THUMB_BOX_H / pageH)
  return { w: Math.max(8, Math.round(pageW * k)), h: Math.max(8, Math.round(pageH * k)) }
}

function Thumb({
  page,
  pageW,
  pageH,
  w,
  h,
  color,
  pdf,
}: {
  page: Page
  pageW: number
  pageH: number
  /** painted size in CSS px (the canvas is `THUMB_DPR` times that in device px) */
  w: number
  h: number
  /** the paper colour this page paints (its own, or the notebook's default) */
  color?: string
  /** the notebook's PDF, when it has one: a PDF page's thumbnail shows the document */
  pdf: PDFDocumentProxy | null
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const dw = Math.max(8, Math.round(w * THUMB_DPR))
  const dh = Math.max(8, Math.round(h * THUMB_DPR))

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const s = dw / pageW // device px per page unit
    let live = true
    const paint = async () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      if (pdf && page.pdfPageIndex !== undefined) {
        // the same rasteriser the page view uses, at the thumbnail's own scale (its own cache,
        // so a rail of thumbnails never evicts the page being read)
        await paintPageBackground(
          ctx,
          pageW,
          pageH,
          s,
          page.template,
          pdf,
          page.pdfPageIndex,
          color,
          'thumb',
          page.pdfRotate ?? 0,
        )
      } else {
        ctx.setTransform(s, 0, 0, s, 0, 0)
        paintTemplate(ctx, pageW, pageH, page.template, color)
      }
      if (!live) return
      ctx.setTransform(s, 0, 0, s, 0, 0)
      // a picture that has not been decoded yet would paint its frame, so wait for it here:
      // the cache makes this an immediate no-op for every page without pictures
      await ensurePictures(page.strokes)
      if (!live) return
      drawStrokes(ctx, page.strokes)
    }
    void paint()
    return () => {
      live = false
    }
    // The page *object* is replaced every time a stroke lands, so depending on it would repaint
    // every thumbnail in the rail on every stroke — the whole notebook, over and over, while the
    // reader is writing. What the thumbnail shows is the paper and the ink: those, and nothing
    // else, decide when it has to be painted again.
  }, [
    page.strokes,
    page.template,
    page.pdfPageIndex,
    page.pdfRotate,
    page.color,
    pageW,
    pageH,
    color,
    pdf,
    dw,
    dh,
  ])

  return (
    <canvas
      ref={ref}
      className="thumb-canvas"
      width={dw}
      height={dh}
      style={{ width: w, height: h }}
    />
  )
}

/** Type a page number to jump to it: 40 pages is a long scroll in the rail. */
function JumpBox({
  current,
  count,
  onJump,
}: {
  current: number
  count: number
  onJump: (i: number) => void
}) {
  const [val, setVal] = useState(String(current + 1))
  useEffect(() => setVal(String(current + 1)), [current])

  const commit = () => {
    const n = Math.round(Number(val))
    if (Number.isFinite(n) && n >= 1 && n <= count) onJump(n - 1)
    setVal(String(current + 1))
  }

  return (
    <span className="page-jump">
      <input
        className="page-jump-input"
        type="number"
        inputMode="numeric"
        min={1}
        max={count}
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
          }
        }}
        onBlur={commit}
        title="Jump to page"
        aria-label="Jump to page"
      />
      <span className="page-jump-total">/ {count}</span>
    </span>
  )
}

export default function ThumbsPanel({
  pages,
  current,
  alsoCurrent = null,
  pageW,
  pageH,
  defaultColor,
  pdf = null,
  onSelect,
  onAdd,
  onDelete,
  onMove,
  onRotate,
  onDuplicate,
  onClose,
}: {
  pages: Page[]
  current: number
  /** the other visible page when a spread is open (the rail marks both) */
  alsoCurrent?: number | null
  pageW: number
  pageH: number
  /** the notebook's paper colour, for pages that do not carry their own */
  defaultColor: string
  /** the notebook's PDF document, so PDF pages show their content in the rail */
  pdf?: PDFDocumentProxy | null
  onSelect: (i: number) => void
  onAdd: () => void
  onDelete: (i: number) => void
  /** move a page one slot up (delta -1) or down (+1) */
  onMove: (i: number, delta: number) => void
  /** turn a PDF page a quarter clockwise: a sideways scan comes upright without leaving the rail */
  onRotate: (i: number) => void
  onDuplicate: (i: number) => void
  onClose: () => void
}) {
  return (
    <div className="thumbs-panel">
      <div className="thumbs-head">
        <span>Pages</span>
        <JumpBox current={current} count={pages.length} onJump={onSelect} />
        <button className="icon-btn small" onClick={onClose} title="Close">
          ×
        </button>
      </div>
      <div className="thumbs-list">
        {pages.map((pg, i) => {
          // a page may carry its own paper; the thumb shows the shape the page really has
          const d = pageDims(pg, { pageW, pageH })
          const fit = thumbFit(d.w, d.h)
          return (
            <div key={pg.id} className={'thumb' + (i === current || i === alsoCurrent ? ' active' : '')} style={{ animationDelay: `${i * 20}ms` }}>
              <button className="thumb-btn" onClick={() => onSelect(i)} title={`Page ${i + 1}`}>
                <span className="thumb-frame">
                  <Thumb
                    page={pg}
                    pageW={d.w}
                    pageH={d.h}
                    w={fit.w}
                    h={fit.h}
                    color={pg.color ?? defaultColor}
                    pdf={pdf}
                  />
                  <span className="thumb-num">{i + 1}</span>
                </span>
              </button>
              <div className="thumb-tools">
                <button
                  className="thumb-tool"
                  onClick={() => onMove(i, -1)}
                  disabled={i === 0}
                  title="Move page up"
                >
                  ↑
                </button>
                <button
                  className="thumb-tool"
                  onClick={() => onMove(i, 1)}
                  disabled={i === pages.length - 1}
                  title="Move page down"
                >
                  ↓
                </button>
                {pg.pdfPageIndex !== undefined && (
                  <button className="thumb-tool" onClick={() => onRotate(i)} title="Rotate page">
                    ↻
                  </button>
                )}
                <button className="thumb-tool" onClick={() => onDuplicate(i)} title="Duplicate page">
                  ⧉
                </button>
                <button className="thumb-tool del" onClick={() => onDelete(i)} title="Delete page">
                  −
                </button>
              </div>
            </div>
          )
        })}
      </div>
      <button className="add-page-btn" onClick={onAdd}>
        + Add page
      </button>
    </div>
  )
}
