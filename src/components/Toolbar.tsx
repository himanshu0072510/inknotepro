import { useEffect, useRef, useState } from 'react'
import type {
  EraserMode,
  LaserSettings,
  PaperSizeId,
  PenType,
  ReadingSettings,
  RulerSettings,
  SaveState,
  ShapeKind,
  TemplateId,
  TextFont,
  Tool,
} from '../types'
import type { GestureSettings } from '../ink/gestures'
import type { OutlineEntry } from '../pdf'
import { PAPER_COLORS, PAPER_SIZES } from '../paper'
import { TEMPLATES } from '../covers'
import { SHAPES } from '../ink/shapes'
import { NIB_PROFILE_LIST } from '../ink/nib'
import { LASER_COLORS } from '../ink/laser'
import { FONT_STACKS, TEXT_FONTS } from '../ink/text'
import { PressureCurve, pressureCurveLabel } from '../ink/pressure'
import ThemePicker from './ThemePicker'

export const PEN_COLORS = [
  '#1a1a1e',
  '#5f6368',
  '#d93025',
  '#e8710a',
  '#f9ab00',
  '#188038',
  '#12b5cb',
  '#1a73e8',
  '#7b1fa2',
  '#d01884',
]

export const HL_COLORS = ['#ffd60a', '#7ef29d', '#8ab4f8', '#f8a5c2', '#ffb27a']

export const PEN_WIDTHS = [1.2, 2.4, 4.5]
export const HL_WIDTHS = [14, 22, 32]
/** Shape outlines, and the weights a shape can be drawn with. */
export const SHAPE_WIDTHS = [1.4, 2.4, 4]
/** Text sizes in page units, offered as Small / Medium / Large. */
export const TEXT_SIZES: Array<{ size: number; label: string }> = [
  { size: 15, label: 'S' },
  { size: 20, label: 'M' },
  { size: 28, label: 'L' },
]

/**
 * Nib profiles, in picker order. They come straight from `ink/nib.ts`, which is also what the
 * renderer and the input code read — so a nib's name, its feel and its ink cannot drift apart.
 */
export const PEN_TYPES = NIB_PROFILE_LIST

export interface ToolbarProps {
  title: string
  onTitleChange: (t: string) => void
  onBack: () => void
  /** whether the reader's work is on this device yet, and the way to retry a failed write */
  saveState: SaveState
  savedAt: number
  onRetrySave: () => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  zoom: number
  onZoomIn: () => void
  onZoomOut: () => void
  onFit: () => void
  onFillScreen: () => void
  pageIndex: number
  pageCount: number
  pagesOpen: boolean
  onTogglePages: () => void
  onExport: () => void
  onExportPdf: () => void
  /** print the page, or the whole notebook, through the browser's print dialog */
  onPrintPage: () => void
  onPrintNotebook: () => void
  /** hand the page (PNG) or the notebook (PDF) to the device's share sheet */
  onSharePage: () => void
  onSharePdf: () => void
  /** focus mode: the page alone on the screen, the chrome out of the way (F) */
  focus: boolean
  onToggleFocus: () => void
  /** a picture the reader picked out of their files, to be placed on the page */
  onInsertImage: (file: File) => void
  fingerDraws: boolean
  onToggleFinger: () => void
  gestures: GestureSettings
  onToggleGesture: (k: keyof GestureSettings) => void
  tool: Tool
  onTool: (t: Tool) => void
  penColor: string
  onPenColor: (c: string) => void
  penWidth: number
  onPenWidth: (w: number) => void
  penType: PenType
  onPenType: (t: PenType) => void
  penPressureCurve: PressureCurve
  onPenPressureCurve: (c: PressureCurve) => void
  hlColor: string
  onHlColor: (c: string) => void
  hlWidth: number
  onHlWidth: (w: number) => void
  /** the Shape tool: which shape, in what colour and weight */
  shape: { kind: ShapeKind; color: string; width: number }
  onShape: (patch: Partial<{ kind: ShapeKind; color: string; width: number }>) => void
  /** the Text tool: the family, size and colour a new box starts with */
  text: { font: TextFont; size: number; color: string }
  onText: (patch: Partial<{ font: TextFont; size: number; color: string }>) => void
  eraserSize: number
  onEraserSize: (n: number) => void
  /** the straight edge lying on the page: which one, where, at what angle, in which units */
  ruler: RulerSettings
  onRuler: (patch: Partial<RulerSettings>) => void
  /** the eraser's shape — whole strokes, or only the part the swipe crossed — and whether it
   *  only takes highlighter away */
  eraserMode: EraserMode
  onEraserMode: (m: EraserMode) => void
  eraserHighlighterOnly: boolean
  onEraserHighlighterOnly: (on: boolean) => void
  /** the laser pointer: its colour, how fast it fades, and its tail */
  laser: LaserSettings
  onLaser: (patch: Partial<LaserSettings>) => void
  selectionCount: number
  onDeleteSelection: () => void
  onDuplicateSelection: () => void
  onCopySelection: () => void
  onCutSelection: () => void
  onPaste: () => void
  /** how many strokes are on the clipboard (0 hides Paste) */
  clipboardCount: number
  /** the imported PDF's bookmark tree, when it has one */
  outline: OutlineEntry[] | null
  onOutlineJump: (pdfPageIndex: number) => void
  /** night mode, two-page spread, handedness */
  reading: ReadingSettings
  onReading: (patch: Partial<ReadingSettings>) => void
  /** toggling the spread also recentres the reader */
  onSpread: (on: boolean) => void
  /** a PDF is open, so there is text to read and copy */
  hasPdf: boolean
  /** the current page's paper setup, shown by the Page setup popover */
  pageSetup: {
    size: PaperSizeId
    landscape: boolean
    color: string
    template: TemplateId
    /** the page comes from the PDF and keeps the document's own geometry */
    isPdfPage: boolean
  }
  /** apply the (whole) paper setup to the current page, or to every page at once */
  onPageSetup: (
    next: { size: PaperSizeId; landscape: boolean; color: string; template: TemplateId },
    all: boolean,
  ) => void
}

export default function Toolbar(p: ToolbarProps) {
  const [gesturesOpen, setGesturesOpen] = useState(false)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [readingOpen, setReadingOpen] = useState(false)
  const [paperOpen, setPaperOpen] = useState(false)
  /** the pen palette: the pens, with the ink each one lays down, under the pen button */
  const [penOpen, setPenOpen] = useState(false)
  /** the Page setup popover writes to every page while this is on */
  const [paperAll, setPaperAll] = useState(false)
  /** the Insert picture menu: where a picture can come from */
  const [imageOpen, setImageOpen] = useState(false)
  /** the print-and-share menu: the browser's printer and the device's share sheet */
  const [shareOpen, setShareOpen] = useState(false)
  const popRef = useRef<HTMLDivElement>(null)
  const outlineRef = useRef<HTMLDivElement>(null)
  const readRef = useRef<HTMLDivElement>(null)
  const paperRef = useRef<HTMLDivElement>(null)
  const penRef = useRef<HTMLDivElement>(null)
  const shareRef = useRef<HTMLDivElement>(null)
  /** the Insert picture button and the two hidden pickers behind it (files, camera) */
  const imageWrapRef = useRef<HTMLDivElement>(null)
  const imageFileRef = useRef<HTMLInputElement>(null)
  const imageCamRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!penOpen) return
    const onDoc = (e: MouseEvent) => {
      if (penRef.current && !penRef.current.contains(e.target as Node)) setPenOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [penOpen])

  useEffect(() => {
    if (!gesturesOpen) return
    const onDoc = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) setGesturesOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [gesturesOpen])

  useEffect(() => {
    if (!outlineOpen) return
    const onDoc = (e: MouseEvent) => {
      if (outlineRef.current && !outlineRef.current.contains(e.target as Node)) setOutlineOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [outlineOpen])

  useEffect(() => {
    if (!readingOpen) return
    const onDoc = (e: MouseEvent) => {
      if (readRef.current && !readRef.current.contains(e.target as Node)) setReadingOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [readingOpen])

  useEffect(() => {
    if (!paperOpen) return
    const onDoc = (e: MouseEvent) => {
      if (paperRef.current && !paperRef.current.contains(e.target as Node)) setPaperOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [paperOpen])

  useEffect(() => {
    if (!imageOpen) return
    const onDoc = (e: MouseEvent) => {
      if (imageWrapRef.current && !imageWrapRef.current.contains(e.target as Node)) setImageOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [imageOpen])

  useEffect(() => {
    if (!shareOpen) return
    const onDoc = (e: MouseEvent) => {
      if (shareRef.current && !shareRef.current.contains(e.target as Node)) setShareOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [shareOpen])

  /** the nib that is currently in hand, for the caption beside the picker */
  const activeNib = PEN_TYPES.find((t) => t.id === p.penType)

  /** A file out of either hidden picker — the reader's files or the camera — goes to the page. */
  const pickImage = (input: HTMLInputElement) => {
    const file = input.files?.[0]
    // the picker is emptied so the same picture can be placed twice in a row
    input.value = ''
    if (file) p.onInsertImage(file)
  }

  return (
    <>
      <div className="toolbar-top">
        <div className="tb-left">
          <button className="icon-btn" onClick={p.onBack} title="Back to library">
            <IconBack />
          </button>
          <input
            className="title-input"
            value={p.title}
            onChange={(e) => p.onTitleChange(e.target.value)}
            spellCheck={false}
          />
          <span
            className={`save-pill ${p.saveState}`}
            data-save={p.saveState}
            title={
              p.saveState === 'error'
                ? 'This change could not be written to this device'
                : p.saveState === 'saving'
                  ? 'Writing to this device…'
                  : p.savedAt
                    ? `Written to this device at ${new Date(p.savedAt).toLocaleTimeString()}`
                    : 'Everything in this notebook is written to this device'
            }
          >
            <span className="save-dot" aria-hidden="true" />
            <span className="save-label">
              {p.saveState === 'saving' ? 'Saving…' : p.saveState === 'error' ? 'Couldn’t save' : 'Saved'}
            </span>
            {p.saveState === 'error' && (
              <button className="save-retry" onClick={p.onRetrySave} title="Try writing this change again">
                Retry
              </button>
            )}
          </span>
        </div>

        <div className="tb-right">
          <div className="btn-group">
            <button className="icon-btn" onClick={p.onUndo} disabled={!p.canUndo} title="Undo (Ctrl+Z)">
              <IconUndo />
            </button>
            <button className="icon-btn" onClick={p.onRedo} disabled={!p.canRedo} title="Redo (Ctrl+Shift+Z)">
              <IconRedo />
            </button>
          </div>
          <div className="btn-group">
            <button className="icon-btn" onClick={p.onZoomOut} title="Zoom out (-)">
              <IconMinus />
            </button>
            <span className="zoom-label">{Math.round(p.zoom * 100)}%</span>
            <button className="icon-btn" onClick={p.onZoomIn} title="Zoom in (+)">
              <IconPlus />
            </button>
            <button className="icon-btn" onClick={p.onFit} title="Fit to screen">
              <IconFit />
            </button>
            <button className="icon-btn" onClick={p.onFillScreen} title="Fill screen">
              <IconFill />
            </button>
          </div>
          {p.outline && p.outline.length > 0 && (
            <div className="gesture-wrap" ref={outlineRef}>
              <button
                className={'icon-btn' + (outlineOpen ? ' active' : '')}
                onClick={() => setOutlineOpen((v) => !v)}
                title="Contents (PDF bookmarks)"
              >
                <IconList />
              </button>
              {outlineOpen && (
                <div className="popover outline-popover">
                  <div className="popover-title">Contents</div>
                  <div className="outline-list">
                    {p.outline.map((e, i) => (
                      <button
                        key={`${e.title}-${i}`}
                        className="outline-item"
                        style={{ paddingLeft: 8 + e.depth * 14 }}
                        onClick={() => {
                          p.onOutlineJump(e.pageIndex)
                          setOutlineOpen(false)
                        }}
                        title={`PDF page ${e.pageIndex + 1}`}
                      >
                        {e.title}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          <button
            className={'icon-btn' + (p.focus ? ' active' : '')}
            onClick={p.onToggleFocus}
            title={p.focus ? 'Leave focus mode (Esc)' : 'Focus mode (F)'}
          >
            <IconFocus />
          </button>
          <div className="gesture-wrap" ref={readRef}>
            <button
              className={'icon-btn' + (readingOpen ? ' active' : '')}
              onClick={() => setReadingOpen((v) => !v)}
              title="Reading (night mode, two-page spread, left-handed)"
            >
              <IconBook />
            </button>
            {readingOpen && (
              <div className="popover">
                <div className="popover-title">Reading</div>
                <button
                  className="reading-row"
                  onClick={() => p.onReading({ night: !p.reading.night })}
                  title="Dark paper, light ink (N)"
                >
                  <span>
                    Night mode
                    <span className="sub">Invert the page for reading in the dark (N)</span>
                  </span>
                  {p.reading.night && <span className="tick">✓</span>}
                </button>
                <button
                  className="reading-row"
                  onClick={() => p.onReading({ auto: !p.reading.auto })}
                  title="Keep night mode in step with this device"
                >
                  <span>
                    Follow the system
                    <span className="sub">Night mode answers to this device's dark setting</span>
                  </span>
                  {p.reading.auto && <span className="tick">✓</span>}
                </button>
                <button
                  className="reading-row"
                  onClick={() => p.onSpread(!p.reading.spread)}
                  title="Show two pages side by side"
                >
                  <span>
                    Two-page spread
                    <span className="sub">A book-like pair; turns move two pages</span>
                  </span>
                  {p.reading.spread && <span className="tick">✓</span>}
                </button>
                <button
                  className="reading-row"
                  onClick={() => p.onReading({ hand: p.reading.hand === 'left' ? 'right' : 'left' })}
                  title="Mirror the rail and the toolbars for a left-handed writer"
                >
                  <span>
                    Left-handed
                    <span className="sub">Rail on the left, toolbar clusters mirrored</span>
                  </span>
                  {p.reading.hand === 'left' && <span className="tick">✓</span>}
                </button>
              </div>
            )}
          </div>
          {/* Page tools, file tools and input settings travel as separate quiet clusters; only
              undo/redo and zoom keep a segmented well, because those are the controls that read
              as one instrument. */}
          <div className="tb-cluster">
            <div className="gesture-wrap" ref={paperRef}>
              <button
                className={'icon-btn' + (paperOpen ? ' active' : '')}
                onClick={() => {
                  setPaperAll(false)
                  setPaperOpen((v) => !v)
                }}
                title="Page setup (paper, orientation, colour)"
              >
                <IconPaper />
              </button>
              {paperOpen && (
                <div className="popover paper-popover">
                  <div className="popover-title">Page setup</div>
                  {p.pageSetup.isPdfPage ? (
                    <p className="popover-hint">
                      This page comes from the PDF, so it keeps the document's own size. Blank pages can
                      take any paper.
                    </p>
                  ) : (
                    <>
                      <div className="pop-label">Paper size</div>
                      <div className="paper-grid">
                        {PAPER_SIZES.map((s) => (
                          <button
                            key={s.id}
                            className={'paper-chip' + (p.pageSetup.size === s.id ? ' active' : '')}
                            onClick={() => p.onPageSetup({ ...p.pageSetup, size: s.id }, paperAll)}
                            title={`${s.label} — ${s.hint}`}
                          >
                            {s.label}
                          </button>
                        ))}
                      </div>
                      <div className="pop-label">Orientation</div>
                      <div className="paper-grid">
                        <button
                          className={'paper-chip wide' + (!p.pageSetup.landscape ? ' active' : '')}
                          onClick={() => p.onPageSetup({ ...p.pageSetup, landscape: false }, paperAll)}
                          title="Portrait"
                        >
                          Portrait
                        </button>
                        <button
                          className={'paper-chip wide' + (p.pageSetup.landscape ? ' active' : '')}
                          onClick={() => p.onPageSetup({ ...p.pageSetup, landscape: true }, paperAll)}
                          title="Landscape"
                        >
                          Landscape
                        </button>
                      </div>
                    </>
                  )}
                  <div className="pop-label">Paper colour</div>
                  <div className="swatches">
                    {PAPER_COLORS.map((c) => (
                      <button
                        key={c.id}
                        className={
                          'swatch' + (p.pageSetup.color.toLowerCase() === c.value.toLowerCase() ? ' active' : '')
                        }
                        style={{ background: c.value }}
                        onClick={() => p.onPageSetup({ ...p.pageSetup, color: c.value }, paperAll)}
                        title={c.label}
                      />
                    ))}
                    <label className="swatch custom-color" title="Custom colour">
                      <input
                        type="color"
                        value={p.pageSetup.color}
                        onChange={(e) => p.onPageSetup({ ...p.pageSetup, color: e.target.value }, paperAll)}
                        aria-label="Custom paper colour"
                      />
                    </label>
                  </div>
                  {!p.pageSetup.isPdfPage && (
                    <>
                      <div className="pop-label">Template</div>
                      <div className="paper-grid">
                        {TEMPLATES.map((t) => (
                          <button
                            key={t.id}
                            className={'paper-chip' + (p.pageSetup.template === t.id ? ' active' : '')}
                            onClick={() => p.onPageSetup({ ...p.pageSetup, template: t.id }, paperAll)}
                            title={`${t.label} paper — ${t.hint}`}
                          >
                            {t.label}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <label className="check-row paper-all">
                    <input type="checkbox" checked={paperAll} onChange={() => setPaperAll((v) => !v)} />
                    Apply to all pages
                  </label>
                </div>
              )}
            </div>
            <button
              className={'icon-btn' + (p.pagesOpen ? ' active' : '')}
              onClick={p.onTogglePages}
              title="Page manager"
            >
              <IconGrid />
            </button>
            <div className="gesture-wrap" ref={imageWrapRef}>
              <button
                className={'icon-btn image-btn' + (imageOpen ? ' active' : '')}
                onClick={() => setImageOpen((v) => !v)}
                title="Insert a picture (from your files, the camera, or a paste)"
              >
                <IconImage />
              </button>
              {imageOpen && (
                <div className="popover image-popover">
                  <div className="popover-title">Insert a picture</div>
                  <button
                    className="reading-row"
                    onClick={() => {
                      setImageOpen(false)
                      imageFileRef.current?.click()
                    }}
                    title="Pick a photo or a screenshot already on this device"
                  >
                    <span>
                      From your files
                      <span className="sub">A photo or a screenshot already on this device</span>
                    </span>
                  </button>
                  <button
                    className="reading-row"
                    onClick={() => {
                      setImageOpen(false)
                      imageCamRef.current?.click()
                    }}
                    title="Take a photo with this device's camera"
                  >
                    <span>
                      From the camera
                      <span className="sub">Opens the camera on a device that has one</span>
                    </span>
                  </button>
                  <p className="popover-hint">You can also paste one (Ctrl+V) or drop a file on the page.</p>
                </div>
              )}
              <input
                ref={imageFileRef}
                className="image-input"
                type="file"
                accept="image/*"
                aria-label="Insert a picture"
                style={{ display: 'none' }}
                onChange={(e) => pickImage(e.currentTarget)}
              />
              <input
                ref={imageCamRef}
                className="image-cam-input"
                type="file"
                accept="image/*"
                capture="environment"
                aria-label="Take a photo"
                style={{ display: 'none' }}
                onChange={(e) => pickImage(e.currentTarget)}
              />
            </div>
          </div>
          <div className="tb-cluster">
            <button className="icon-btn" onClick={p.onExport} title="Export current page as PNG">
              <IconExport />
            </button>
            <button className="icon-btn" onClick={p.onExportPdf} title="Export notebook as PDF">
              <IconPdf />
            </button>
            <div className="gesture-wrap" ref={shareRef}>
              <button
                className={'icon-btn' + (shareOpen ? ' active' : '')}
                onClick={() => setShareOpen((v) => !v)}
                title="Print & share"
              >
                <IconShare />
              </button>
              {shareOpen && (
                <div className="popover share-popover">
                  <div className="popover-title">Print &amp; share</div>
                  <button
                    className="reading-row"
                    onClick={() => {
                      setShareOpen(false)
                      p.onPrintPage()
                    }}
                    title="Print this page"
                  >
                    <span>
                      Print this page
                      <span className="sub">The page as it looks, one to a sheet</span>
                    </span>
                  </button>
                  <button
                    className="reading-row"
                    onClick={() => {
                      setShareOpen(false)
                      p.onPrintNotebook()
                    }}
                    title="Print the notebook"
                  >
                    <span>
                      Print the notebook
                      <span className="sub">Every page, with the printer's settings to follow</span>
                    </span>
                  </button>
                  <button
                    className="reading-row"
                    onClick={() => {
                      setShareOpen(false)
                      p.onSharePage()
                    }}
                    title="Share this page (PNG)"
                  >
                    <span>
                      Share this page (PNG)
                      <span className="sub">To your device's share sheet, or Downloads</span>
                    </span>
                  </button>
                  <button
                    className="reading-row"
                    onClick={() => {
                      setShareOpen(false)
                      p.onSharePdf()
                    }}
                    title="Share the notebook (PDF)"
                  >
                    <span>
                      Share the notebook (PDF)
                      <span className="sub">The whole notebook, ready to send</span>
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>
          <div className="tb-cluster">
            <ThemePicker reading={p.reading} onReading={p.onReading} />
          </div>
          <div className="tb-cluster">
            <button
              className={'icon-btn' + (p.fingerDraws ? ' active' : '')}
              onClick={p.onToggleFinger}
              title={p.fingerDraws ? 'Finger drawing on' : 'Finger drawing off (pen only)'}
            >
              <IconHand />
            </button>
            <div className="gesture-wrap" ref={popRef}>
              <button
                className={'icon-btn' + (gesturesOpen ? ' active' : '')}
                onClick={() => setGesturesOpen((v) => !v)}
                title="Pen gestures"
              >
                <IconSparkle />
              </button>
              {gesturesOpen && (
                <div className="popover">
                  <div className="popover-title">Pen gestures</div>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={p.gestures.scribble}
                      onChange={() => p.onToggleGesture('scribble')}
                    />
                    Scribble to erase
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={p.gestures.circleLasso}
                      onChange={() => p.onToggleGesture('circleLasso')}
                    />
                    Circle to select
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={p.gestures.straighten}
                      onChange={() => p.onToggleGesture('straighten')}
                    />
                    Draw &amp; hold to snap shapes
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={p.gestures.tapUndo}
                      onChange={() => p.onToggleGesture('tapUndo')}
                    />
                    Two-finger tap to undo
                  </label>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="toolbar-bottom">
        <div className="tools">
          {/* The pen button opens the palette of pens — each one with the ink it lays down —
              and picking from it hands the reader that nib and the pen itself. There is one
              pen icon, not a shelf of eight: the row of chips took the room the paper needs,
              and the palette says the same thing in a place the hand goes for it. */}
          <div className="pen-wrap" ref={penRef}>
            <button
              className={'tool-btn' + (p.tool === 'pen' ? ' active' : '')}
              onClick={() => setPenOpen(!penOpen)}
              title="Pen (P)"
              aria-expanded={penOpen}
            >
              <IconPen />
            </button>
            {penOpen && (
              <div className="pen-palette" role="dialog" aria-label="Pens">
                <div className="popover-title">Pens</div>
                <div className="pen-palette-list">
                  {PEN_TYPES.map((t) => (
                    <button
                      key={t.id}
                      className={'pen-palette-btn' + (p.penType === t.id ? ' active' : '')}
                      onClick={() => {
                        p.onPenType(t.id)
                        setPenOpen(false)
                      }}
                      title={`${t.label} — ${t.hint}`}
                      aria-pressed={p.penType === t.id}
                    >
                      <span className="pen-palette-ink" aria-hidden="true">
                        <PenTypeIcon type={t.id} />
                      </span>
                      <span className="pen-palette-text">
                        <span className="pen-palette-name">{t.label}</span>
                        <span className="pen-palette-hint">{t.hint}</span>
                      </span>
                    </button>
                  ))}
                </div>
                <div className="pen-palette-divider" />
                <div className="pen-palette-pressure-curve">
                  <label className="pen-palette-pressure-label">Pressure Curve</label>
                  <select
                    className="pen-palette-pressure-select"
                    value={p.penPressureCurve}
                    onChange={(e) => {
                      p.onPenPressureCurve(e.target.value as PressureCurve)
                    }}
                    aria-label="Pressure curve"
                  >
                    {Object.values(PressureCurve).map((curve) => (
                      <option key={curve} value={curve}>
                        {pressureCurveLabel(curve)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>
          <button
            className={'tool-btn' + (p.tool === 'highlighter' ? ' active' : '')}
            onClick={() => p.onTool('highlighter')}
            title="Highlighter (H)"
          >
            <IconHighlighter />
          </button>
          <button
            className={'tool-btn' + (p.tool === 'eraser' ? ' active' : '')}
            onClick={() => p.onTool('eraser')}
            title="Eraser (E)"
          >
            <IconEraser />
          </button>
          <button
            className={'tool-btn' + (p.tool === 'select' ? ' active' : '')}
            onClick={() => p.onTool('select')}
            title="Select (S) — or circle with the pen"
          >
            <IconLasso />
          </button>
          <button
            className={'tool-btn' + (p.tool === 'shape' ? ' active' : '')}
            onClick={() => p.onTool('shape')}
            title="Shape (A) — line, arrow, rectangle, ellipse, triangle"
          >
            <IconShape />
          </button>
          <button
            className={'tool-btn' + (p.tool === 'text' ? ' active' : '')}
            onClick={() => p.onTool('text')}
            title={
              p.hasPdf
                ? 'Text (T) — tap the page to type, drag to select the PDF’s text'
                : 'Text (T) — tap the page to type'
            }
          >
            <IconText />
          </button>
          <button
            className={'tool-btn' + (p.tool === 'laser' ? ' active' : '')}
            onClick={() => p.onTool('laser')}
            title="Laser pointer (L) — a glowing trail that fades"
          >
            <IconLaser />
          </button>
          {/* The straight edge is not a tool — the pen still draws — so it keeps its own class
              and its own on/off, and the tool row's active tool stays the one in hand. */}
          <button
            className={'ruler-btn' + (p.ruler.kind !== 'off' ? ' active' : '')}
            onClick={() => p.onRuler({ kind: p.ruler.kind === 'off' ? 'ruler' : 'off' })}
            title="Ruler (R) — a straight edge for straight lines and angles"
            aria-pressed={p.ruler.kind !== 'off'}
          >
            <IconRuler />
          </button>
        </div>

        <div className="tool-options">
          {p.ruler.kind !== 'off' && (
            <>
              <div className="seg" role="group" aria-label="Straight edge">
                <button
                  className={'seg-btn' + (p.ruler.kind === 'ruler' ? ' active' : '')}
                  onClick={() => p.onRuler({ kind: 'ruler' })}
                  title="A ruler for straight lines and lengths"
                  aria-pressed={p.ruler.kind === 'ruler'}
                >
                  Ruler
                </button>
                <button
                  className={'seg-btn' + (p.ruler.kind === 'protractor' ? ' active' : '')}
                  onClick={() => p.onRuler({ kind: 'protractor' })}
                  title="A protractor for angles"
                  aria-pressed={p.ruler.kind === 'protractor'}
                >
                  Protractor
                </button>
              </div>
              <div className="seg" role="group" aria-label="Ruler units">
                <button
                  className={'seg-btn' + (p.ruler.imperial ? '' : ' active')}
                  onClick={() => p.onRuler({ imperial: false })}
                  title="Millimetres and centimetres"
                  aria-pressed={!p.ruler.imperial}
                >
                  mm
                </button>
                <button
                  className={'seg-btn' + (p.ruler.imperial ? ' active' : '')}
                  onClick={() => p.onRuler({ imperial: true })}
                  title="Inches and sixteenths"
                  aria-pressed={p.ruler.imperial}
                >
                  inch
                </button>
              </div>
            </>
          )}
          {p.tool === 'pen' && (
            <>
              <div className="nib-name" title={activeNib?.hint}>
                {activeNib?.label}
              </div>
              <div className="swatches">
                {PEN_COLORS.map((c) => (
                  <button
                    key={c}
                    className={'swatch' + (p.penColor === c ? ' active' : '')}
                    style={{ background: c }}
                    onClick={() => p.onPenColor(c)}
                    title={c}
                  />
                ))}
              </div>
              <div className="widths">
                {PEN_WIDTHS.map((w) => (
                  <button
                    key={w}
                    className={'width-btn' + (p.penWidth === w ? ' active' : '')}
                    onClick={() => p.onPenWidth(w)}
                    title={`Pen size ${w}`}
                  >
                    <span className="dot" style={{ width: 3 + w * 1.6, height: 3 + w * 1.6 }} />
                  </button>
                ))}
              </div>
            </>
          )}

          {p.tool === 'highlighter' && (
            <>
              <div className="swatches">
                {HL_COLORS.map((c) => (
                  <button
                    key={c}
                    className={'swatch' + (p.hlColor === c ? ' active' : '')}
                    style={{ background: c }}
                    onClick={() => p.onHlColor(c)}
                    title={c}
                  />
                ))}
              </div>
              <div className="widths">
                {HL_WIDTHS.map((w) => (
                  <button
                    key={w}
                    className={'width-btn' + (p.hlWidth === w ? ' active' : '')}
                    onClick={() => p.onHlWidth(w)}
                    title={`Highlighter size ${w}`}
                  >
                    <span className="bar" style={{ height: 3 + w * 0.22 }} />
                  </button>
                ))}
              </div>
            </>
          )}

          {p.tool === 'eraser' && (
            <>
              <div className="seg" role="group" aria-label="Eraser mode">
                <button
                  className={'seg-btn' + (p.eraserMode === 'stroke' ? ' active' : '')}
                  onClick={() => p.onEraserMode('stroke')}
                  title="Erase whole strokes"
                  aria-pressed={p.eraserMode === 'stroke'}
                >
                  Whole stroke
                </button>
                <button
                  className={'seg-btn' + (p.eraserMode === 'partial' ? ' active' : '')}
                  onClick={() => p.onEraserMode('partial')}
                  title="Erase only the part the eraser crosses"
                  aria-pressed={p.eraserMode === 'partial'}
                >
                  Partial
                </button>
              </div>
              <label className="eraser-option" title="Only take highlighter away, leaving ink untouched">
                <input
                  type="checkbox"
                  checked={p.eraserHighlighterOnly}
                  onChange={(e) => p.onEraserHighlighterOnly(e.target.checked)}
                />
                <span className="hint-text">Highlighter only</span>
              </label>
              <div className="eraser-option">
                <span className="hint-text">Size</span>
                <input
                  type="range"
                  min={8}
                  max={40}
                  value={p.eraserSize}
                  aria-label="Eraser size"
                  onChange={(e) => p.onEraserSize(Number(e.target.value))}
                />
              </div>
            </>
          )}

          {p.tool === 'shape' && (
            <>
              <div className="pen-types">
                {SHAPES.map((s) => (
                  <button
                    key={s.id}
                    className={'pen-type-btn' + (p.shape.kind === s.id ? ' active' : '')}
                    onClick={() => p.onShape({ kind: s.id })}
                    title={s.hint}
                    aria-label={s.label}
                    aria-pressed={p.shape.kind === s.id}
                  >
                    <ShapeIcon kind={s.id} />
                    <span>{s.label}</span>
                  </button>
                ))}
              </div>
              <div className="swatches">
                {PEN_COLORS.map((c) => (
                  <button
                    key={c}
                    className={'swatch' + (p.shape.color === c ? ' active' : '')}
                    style={{ background: c }}
                    onClick={() => p.onShape({ color: c })}
                    title={c}
                  />
                ))}
              </div>
              <div className="widths">
                {SHAPE_WIDTHS.map((w) => (
                  <button
                    key={w}
                    className={'width-btn' + (p.shape.width === w ? ' active' : '')}
                    onClick={() => p.onShape({ width: w })}
                    title={`Shape weight ${w}`}
                  >
                    <span className="dot" style={{ width: 3 + w * 1.6, height: 3 + w * 1.6 }} />
                  </button>
                ))}
              </div>
            </>
          )}

          {p.tool === 'text' && (
            <>
              <div className="pop-label inline">Font</div>
              <div className="paper-grid">
                {TEXT_FONTS.map((f) => (
                  <button
                    key={f.id}
                    className={'paper-chip' + (p.text.font === f.id ? ' active' : '')}
                    style={{ fontFamily: FONT_STACKS[f.id] }}
                    onClick={() => p.onText({ font: f.id })}
                    title={`${f.label} text`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <div className="pop-label inline">Size</div>
              <div className="paper-grid">
                {TEXT_SIZES.map((s) => (
                  <button
                    key={s.label}
                    className={'paper-chip' + (p.text.size === s.size ? ' active' : '')}
                    onClick={() => p.onText({ size: s.size })}
                    title={`Text size ${s.size}`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              <div className="swatches">
                {PEN_COLORS.map((c) => (
                  <button
                    key={c}
                    className={'swatch' + (p.text.color === c ? ' active' : '')}
                    style={{ background: c }}
                    onClick={() => p.onText({ color: c })}
                    title={c}
                  />
                ))}
              </div>
              <span className="hint-text">
                {p.hasPdf
                  ? 'Tap the page to type · drag across it to select the PDF’s text'
                  : 'Tap the page to type · double-click a box to edit it'}
              </span>
            </>
          )}

          {p.tool === 'laser' && (
            <>
              <div className="swatches" role="group" aria-label="Laser colour">
                {LASER_COLORS.map((c) => (
                  <button
                    key={c}
                    className={'swatch' + (p.laser.color === c ? ' active' : '')}
                    style={{ background: c }}
                    onClick={() => p.onLaser({ color: c })}
                    title={`Laser colour ${c}`}
                  />
                ))}
              </div>
              <label className="laser-opt" title="How long the trail takes to fade away once the pointer lifts">
                <span className="laser-opt-name">Fade</span>
                <input
                  className="laser-range"
                  type="range"
                  min={0.5}
                  max={6}
                  step={0.5}
                  value={p.laser.fade}
                  onChange={(e) => p.onLaser({ fade: Number(e.target.value) })}
                  aria-label="Fade seconds"
                />
                <span className="laser-opt-val">{p.laser.fade}s</span>
              </label>
              <label className="laser-opt" title="How much of the path the bright tail behind the tip holds">
                <span className="laser-opt-name">Tail</span>
                <input
                  className="laser-range"
                  type="range"
                  min={0.1}
                  max={2}
                  step={0.1}
                  value={p.laser.tail}
                  onChange={(e) => p.onLaser({ tail: Number(e.target.value) })}
                  aria-label="Tail seconds"
                />
                <span className="laser-opt-val">{p.laser.tail.toFixed(1)}s</span>
              </label>
              <label className="laser-opt" title="How thick the tail behind the tip is">
                <span className="laser-opt-name">Width</span>
                <input
                  className="laser-range"
                  type="range"
                  min={2}
                  max={28}
                  step={2}
                  value={p.laser.tailWidth}
                  onChange={(e) => p.onLaser({ tailWidth: Number(e.target.value) })}
                  aria-label="Tail thickness"
                />
                <span className="laser-opt-val">{p.laser.tailWidth}</span>
              </label>
            </>
          )}

          {p.tool === 'select' && (
            <div className="sel-actions">
              <span className="hint-text">
                {p.selectionCount > 0
                  ? `${p.selectionCount} stroke${p.selectionCount > 1 ? 's' : ''} selected`
                  : p.clipboardCount > 0
                    ? `${p.clipboardCount} stroke${p.clipboardCount > 1 ? 's' : ''} on the clipboard`
                    : 'Draw a lasso around what you want — or circle strokes with the pen'}
              </span>
              {p.selectionCount > 0 && (
                <>
                  <button className="pill-btn" onClick={p.onCutSelection} title="Cut (Ctrl+X)">
                    Cut
                  </button>
                  <button className="pill-btn" onClick={p.onCopySelection} title="Copy (Ctrl+C)">
                    Copy
                  </button>
                </>
              )}
              {p.clipboardCount > 0 && (
                <button className="pill-btn" onClick={p.onPaste} title="Paste onto this page (Ctrl+V)">
                  Paste
                </button>
              )}
              {p.selectionCount > 0 && (
                <>
                  <button className="pill-btn" onClick={p.onDuplicateSelection} title="Duplicate (Ctrl+D)">
                    Duplicate
                  </button>
                  <button className="pill-btn danger" onClick={p.onDeleteSelection} title="Delete (Del)">
                    Delete
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  )
}

/* --------------------------------- icons --------------------------------- */

function Svg({ children, size = 20 }: { children: React.ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  )
}

function IconList() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M5 7h14M8 12h11M11 17h8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  )
}

function IconBack() {
  return (
    <Svg>
      <path d="M15 5l-7 7 7 7" />
    </Svg>
  )
}

/**
 * Ink-sample glyphs for the pen picker: each one shows how that nib lays ink down, so the row
 * reads as a shelf of pens rather than eight abstract icons.
 */
function PenTypeIcon({ type }: { type: PenType }) {
  if (type === 'fineliner') {
    return (
      <Svg size={16}>
        <path d="M4 15.6c4.4.4 6.4-8.2 11.4-7.6" strokeWidth="1" />
        <path d="M17 3.6l3.4 3.4-2.6 2.6-3.4-3.4z" strokeWidth="1.5" />
      </Svg>
    )
  }
  if (type === 'gel') {
    return (
      <Svg size={16}>
        <path d="M3.8 15.4c4.6.4 6.6-8.4 11.6-7.8" strokeWidth="3" strokeOpacity="0.55" />
        <path d="M18.4 4.6l1.2 1.2" strokeWidth="2.4" />
      </Svg>
    )
  }
  if (type === 'fountain') {
    return (
      <Svg size={16}>
        <path d="M12 3.4l3.4 6L12 20.6l-3.4-11.2z" strokeWidth="1.5" />
        <path d="M12 9.6v5" strokeWidth="1.2" />
      </Svg>
    )
  }
  if (type === 'calligraphy') {
    return (
      <Svg size={16}>
        {/* a chisel tip: wide across the blade, a hairline along it */}
        <path d="M5 18.4L14.6 6.6" strokeWidth="0.9" />
        <path d="M15.6 4.2l4.2 1.6-1.4 4.4-4.2-1.6z" strokeWidth="1.5" />
      </Svg>
    )
  }
  if (type === 'marker') {
    return (
      <Svg size={16}>
        <path d="M3.6 16.4c5-.4 6.8-9.4 12-9" strokeWidth="5" strokeOpacity="0.7" />
      </Svg>
    )
  }
  if (type === 'brush') {
    return (
      <Svg size={16}>
        <path d="M3.6 17.6c6 0 9-3.2 9.4-7" strokeWidth="3.4" />
        <path d="M13.6 8.4L17.4 3l3 3-5.2 3.9" strokeWidth="1.5" />
      </Svg>
    )
  }
  if (type === 'pencil') {
    return (
      <Svg size={16}>
        <path d="M4 15.4c4.4.6 6.4-8 11.2-7.4" strokeWidth="2.8" strokeDasharray="2.2 1.5" />
      </Svg>
    )
  }
  return (
    <Svg size={16}>
      <path d="M3.8 15.2c4.4.4 6.4-8.2 11.4-7.6" strokeWidth="2.4" />
      <circle cx="19.4" cy="6.4" r="1.5" fill="currentColor" stroke="none" />
    </Svg>
  )
}
function IconUndo() {
  return (
    <Svg>
      <path d="M8 6L4 10l4 4" />
      <path d="M4 10h9a6 6 0 0 1 0 12h-2" />
    </Svg>
  )
}
function IconRedo() {
  return (
    <Svg>
      <path d="M16 6l4 4-4 4" />
      <path d="M20 10h-9a6 6 0 0 0 0 12h2" />
    </Svg>
  )
}
function IconPlus() {
  return (
    <Svg>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  )
}
function IconMinus() {
  return (
    <Svg>
      <path d="M5 12h14" />
    </Svg>
  )
}
function IconFit() {
  return (
    <Svg>
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <rect x="9" y="9" width="6" height="6" rx="1.2" />
    </Svg>
  )
}
function IconFill() {
  return (
    <Svg>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      {/* the page runs to the screen's edges, past the bottom */}
      <path d="M6.5 5.5h11v15" />
    </Svg>
  )
}
function IconGrid() {
  return (
    <Svg>
      <rect x="4" y="4" width="7" height="9" rx="1.5" />
      <rect x="13" y="4" width="7" height="9" rx="1.5" />
      <rect x="4" y="15" width="7" height="5" rx="1.5" />
      <rect x="13" y="15" width="7" height="5" rx="1.5" />
    </Svg>
  )
}
/** A sheet of paper: the Page setup button. */
function IconPaper() {
  return (
    <Svg>
      <rect x="5" y="3.5" width="14" height="17" rx="2" />
      <path d="M9 9h6M9 13h6M9 17h3.5" />
    </Svg>
  )
}
/** A framed picture: the Insert picture button. */
function IconImage() {
  return (
    <Svg>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="M5 17.5l4.2-4.6 3.1 3 2.6-2.4 4.1 4" />
    </Svg>
  )
}
function IconPdf() {
  return (
    <Svg>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M12 11v6" />
      <path d="m9.5 14.5 2.5 2.5 2.5-2.5" />
    </Svg>
  )
}

function IconExport() {
  return (
    <Svg>
      <path d="M12 4v10" />
      <path d="M8 10l4 4 4-4" />
      <path d="M5 19h14" />
    </Svg>
  )
}
function IconBook() {
  return (
    <Svg>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H10a2 2 0 0 1 2 2 2 2 0 0 1 2-2h4.5A1.5 1.5 0 0 1 20 5.5V17a1.5 1.5 0 0 1-1.5 1.5H13a1 1 0 0 0-1 1 1 1 0 0 0-1-1H5.5A1.5 1.5 0 0 1 4 17z" />
      <path d="M12 6v13.5" />
    </Svg>
  )
}

/** Focus mode: the page pulled out to the corners of the screen, the furniture gone. */
function IconFocus() {
  return (
    <Svg>
      <path d="M4 9V4h5" />
      <path d="M20 9V4h-5" />
      <path d="M4 15v5h5" />
      <path d="M20 15v5h-5" />
    </Svg>
  )
}

/** Print & share: a sheet handed out of the window it sits in. */
function IconShare() {
  return (
    <Svg>
      <path d="M12 3v11" />
      <path d="m8 6 4-3 4 3" />
      <path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" />
    </Svg>
  )
}

function IconText() {
  return (
    <Svg>
      <path d="M5 7V5h14v2" />
      <path d="M12 5v14" />
      <path d="M9 19h6" />
    </Svg>
  )
}

/** The laser pointer: a hand-held beam ending on a bright spot, with the light coming off it. */
function IconLaser() {
  return (
    <Svg>
      <path d="M3.6 20.4l5.4-5.4" strokeWidth="2.6" />
      <path d="M11.4 12.6l3.4-3.4" strokeWidth="1.5" strokeDasharray="0.5 3.1" />
      <circle cx="17.6" cy="6.4" r="2.5" />
      <path d="M17.6 1.6v1.3M22.4 6.4h-1.3M21 3l-.9.9" strokeWidth="1.4" />
    </Svg>
  )
}

/** The straight edge: a rule lying at an angle, with its own ticks. */
function IconRuler() {
  return (
    <Svg>
      <rect x="2.8" y="7.4" width="18.4" height="6.2" rx="1.1" transform="rotate(-30 12 10.5)" />
      <path d="M9.1 15.2l1.2-.7M11.6 13.8l1.2-.7M14.1 12.4l1.2-.7" strokeWidth="1.4" />
      <path d="M4.2 19.6l2.3 1.9" strokeWidth="1.4" />
    </Svg>
  )
}

/** The Shape tool: a square and a circle, the two shapes every diagram starts with. */
function IconShape() {
  return (
    <Svg>
      <rect x="3.5" y="3.5" width="11" height="11" rx="2.5" />
      <circle cx="14.5" cy="14.5" r="6" />
    </Svg>
  )
}

/** A glyph per shape, drawn the way the tool lays it down. */
function ShapeIcon({ kind }: { kind: ShapeKind }) {
  if (kind === 'line') {
    return (
      <Svg size={16}>
        <path d="M4 18L18 6" />
      </Svg>
    )
  }
  if (kind === 'arrow') {
    return (
      <Svg size={16}>
        <path d="M4 18L18 6" />
        <path d="M11.5 6H18v6.5" />
      </Svg>
    )
  }
  if (kind === 'ellipse') {
    return (
      <Svg size={16}>
        <ellipse cx="12" cy="12" rx="8.5" ry="6.5" />
      </Svg>
    )
  }
  if (kind === 'triangle') {
    return (
      <Svg size={16}>
        <path d="M12 4.5L20 19H4z" />
      </Svg>
    )
  }
  return (
    <Svg size={16}>
      <rect x="4" y="5" width="16" height="14" rx="3" />
    </Svg>
  )
}

function IconHand() {
  return (
    <Svg>
      <path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V10" />
      <path d="M12 10V4.5a1.5 1.5 0 0 1 3 0V11" />
      <path d="M15 11V6.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7h-.5a6 6 0 0 1-5.2-3l-2-3.4a1.5 1.5 0 0 1 2.6-1.5L9 16" />
    </Svg>
  )
}
function IconSparkle() {
  return (
    <Svg>
      <path d="M12 4l1.4 4.2L18 9.6l-4.6 1.4L12 15.2l-1.4-4.2L6 9.6l4.6-1.4z" />
      <path d="M18.5 15l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z" />
    </Svg>
  )
}
function IconPen() {
  return (
    <Svg>
      <path d="M5 19.5l1.2-4L17.6 4a1.9 1.9 0 0 1 2.7 2.7L9 18.3l-4 1.2z" />
      <path d="M14.5 7l2.5 2.5" />
    </Svg>
  )
}
function IconHighlighter() {
  return (
    <Svg>
      <path d="M9 14l-2.5 2.5a1.4 1.4 0 0 0 0 2l.9.9a1.4 1.4 0 0 0 2 0L12 17" />
      <path d="M10 15L18.2 6.8a1.9 1.9 0 0 0 0-2.7 1.9 1.9 0 0 0-2.7 0L7 12.5" />
      <path d="M5 21h14" />
    </Svg>
  )
}
function IconEraser() {
  return (
    <Svg>
      <path d="M8.5 18.5L4.8 14.8a2 2 0 0 1 0-2.8l7.2-7.2a2 2 0 0 1 2.8 0l4.4 4.4a2 2 0 0 1 0 2.8l-7.9 7.9H8.5z" />
      <path d="M8 10l6.5 6.5" />
      <path d="M14 21h6" />
    </Svg>
  )
}
function IconLasso() {
  return (
    <Svg>
      <ellipse cx="12" cy="10.5" rx="7.5" ry="5.5" />
      <path d="M9.5 16.2c-.3 1.6.3 2.9 1.4 3.4" />
      <circle cx="10.4" cy="20.2" r="1.2" />
    </Svg>
  )
}
