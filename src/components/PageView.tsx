import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { InkOp, EraserMode, LaserSettings, Page, PenType, Point, RulerSettings, ShapeKind, Stroke, TextFont, Tool } from '../types'
import type { Bounds } from '../ink/util'
import { rotateStrokes, scaleStrokes, strokeBounds, strokeHit, strokesBounds, uid } from '../ink/util'
import { trimStroke } from '../ink/erase'
import { ensurePictures } from '../ink/image'
import { RulerOverlay } from './RulerOverlay'
import { drawReadout, lineAngleDeg, projectOnLock, readoutText, rulerLockAt, type RulerLock } from '../ink/ruler'
import {
  drawStroke,
  drawStrokes,
  liveStrokeGeometry,
  paintPageBackground,
  paintTemplate,
  peekPageRaster,
  rasterizeBlock,
  rasterizePage,
} from '../ink/render'
import {
  FONT_STACKS,
  TEXT_LINE_HEIGHT,
  measureText,
  textLayout,
  textStrokeAt,
  withTextContent,
} from '../ink/text'
import { SHAPE_MIN_DRAG, shapeStrokes, type ShapeDrag } from '../ink/shapes'
import { nibWidthFactor, NIB_PROFILES } from '../ink/nib'
import { pointsBounds } from '../ink/smooth'
import { CurvedBuilder } from '../ink/builders'
import { pointsFromPenPath, type PenPath } from '../ink/penpath'
import { drawLaser, type LaserPoint } from '../ink/laser'
import { pageTextSpans, type TextSpan } from '../pdf-text'
import {
  classifyHeldShape,
  isClosedShape,
  isLassoLoop,
  isScribble,
  snappedShapeStroke,
  straightLineStroke,
  strokesInLasso,
  strokesInsideLoop,
  type GestureSettings,
} from '../ink/gestures'

export interface PenSettings {
  color: string
  width: number
  /** pen profile (nib shape); ignored by, and optional for, the highlighter */
  type?: PenType
}

/** The Shape tool's settings: which shape, in what colour and weight. */
export interface ShapeSettings {
  kind: ShapeKind
  color: string
  width: number
}

/** The Text tool's settings for a new box. */
export interface TextSettings {
  color: string
  size: number
  font: TextFont
}

/**
 * Palm rejection heuristic: touch contacts at least this wide (CSS px) are treated as a
 * palm resting on the screen and never start a stroke. Devices scale reported contact
 * geometry differently (a fingertip can be reported 40+ px wide on some panels), so the
 * threshold also tracks the narrowest contact seen: anything roughly twice that is a palm.
 * Set to 0 to disable the check.
 */
const PALM_CONTACT_PX = 48
const PALM_MAX_PX = 110

export interface PageViewProps {
  page: Page
  pageW: number
  pageH: number
  /** the paper colour to paint: this page's own, or the notebook's default */
  color?: string
  renderScale: number
  zoom: number
  /** the viewport's pan, in screen px: the layers re-cut when the reader pans the page */
  pan: { x: number; y: number }
  tool: Tool
  pen: PenSettings
  highlighter: PenSettings
  /** the shape the Shape tool lays down */
  shape: ShapeSettings
  /** colour, size and family a new text box starts with */
  text: TextSettings
  eraserSize: number
  /** the eraser's shape: whole strokes, or only the part the swipe crossed */
  eraserMode: EraserMode
  /** the eraser only takes highlighter away, leaving ink untouched */
  eraserHighlighterOnly: boolean
  /** the straight edge lying on the page, if any: strokes that start on it are locked to it */
  ruler: RulerSettings
  onRuler: (patch: Partial<RulerSettings>) => void
  /** the laser pointer's colour, fade time and tail */
  laser: LaserSettings
  pdf: PDFDocumentProxy | null
  selection: string[]
  gestures: GestureSettings
  fingerDraws: boolean
  spaceDown: boolean
  onSelectionChange: (ids: string[]) => void
  onCommit: (nextStrokes: Stroke[], op: InkOp) => void
  /** The selection was resized or rotated: `before` is what the strokes were, `after` what
   *  they became (same ids, so the selection survives the change). */
  onTransformStrokes: (before: Stroke[], after: Stroke[]) => void
  onGestureFeedback: (msg: string) => void
  onPanMove: (dx: number, dy: number) => void
  onPinchStart: (cx: number, cy: number) => void
  onPinchMove: (g: { scale: number; cx: number; cy: number }) => void
  onPinchEnd: () => void
  /**
   * Finger/wheel scroll in *pointer* deltas (drag down = content down, like dragging paper).
   * The host decides whether that pans the viewport or turns the page.
   */
  onScrollMove: (dx: number, dy: number) => void
  onScrollEnd: () => void
  /** PDF page indices either side of this one, to rasterise ahead of the reader. */
  prefetchPdf?: string
  /** A two-finger tap or a three-finger tap on a tablet: undo / redo, no keyboard needed. */
  onUndo: () => void
  onRedo: () => void
  /** The stylus side button was pressed while hovering: the host toggles its eraser. */
  onPenButtonPress: () => void
}

type PointerMode =
  | 'draw'
  | 'erase'
  | 'marquee'
  | 'move'
  | 'transform'
  | 'pan'
  | 'pinch'
  | 'scroll'
  | 'laser'
  | null

/**
 * The longest trail the laser keeps, in samples. The trail is one polyline however long it is,
 * so this only exists to bound memory on a pointer that never lifts; at the distance gate that
 * feeds it, 4000 samples is several page widths of writing.
 */
const LASER_MAX_POINTS = 4000

/**
 * The state of one swipe of the partial eraser. `current` is the page's strokes the way the
 * canvas is being shown — originals for strokes the swipe has not touched, the pieces left
 * behind for the ones it has — and the page itself is not written to until the pointer lifts,
 * so the whole swipe is a single undo. `before` remembers each original as it was, and
 * `lineage` maps a piece back to the stroke it came out of, which is what tells the two sides
 * of that undo apart once a piece has been cut again.
 */
interface PartialErase {
  pageId: string
  radius: number
  current: Stroke[]
  before: Map<string, Stroke>
  lineage: Map<string, string>
}

/**
 * An open text box editor. `stroke` is null while a brand-new box is being typed (nothing is
 * written to the page until it is committed, so an abandoned box leaves no trace).
 */
interface TextEditor {
  stroke: Stroke | null
  /** baseline origin of the first line, in page units */
  x: number
  y: number
  font: TextFont
  size: number
  color: string
  value: string
}

/** Grips on the selection box: the four corners resize, the stem above the box rotates. */
type SelHandle = 'nw' | 'ne' | 'sw' | 'se' | 'rot'

/** How far above the box the rotate grip floats, in screen pixels. */
const ROTATE_OFFSET_PX = 26

/** Two-finger gesture state: contacts, pinch base, and pan/scroll intent. */
interface PinchBase {
  dist0: number
  cx0: number
  cy0: number
  /** centroid of the previous move (incremental deltas for pan/scroll) */
  lx: number
  ly: number
  /** previous sampled scale: one confirming sample is required before calling it a zoom */
  prevScale: number
}

/** A touch contact position. */
interface Contact {
  x: number
  y: number
}

/** Two-finger geometry: distance between the fingertips and their midpoint. */
interface TouchGeom {
  dist: number
  cx: number
  cy: number
}

/** A candidate two/three-finger tap: contacts land and lift quickly without travelling. */
interface TapCandidate {
  t0: number
  /** most fingertips that were down at once */
  maxCount: number
  moved: boolean
  active: Map<number, { x: number; y: number }>
}

/** Longer than this, or further than this, and the gesture was a pinch/scroll, not a tap. */
const TAP_WINDOW_MS = 320
const TAP_MOVE_PX = 14

/**
 * Is the stylus side button held? Pointer events report the spec'd barrel/eraser button as
 * 5, and a held S Pen adds the same bit to `buttons` while the nib keeps reporting button 0.
 */
function penButtonHeld(e: { pointerType: string; button: number; buttons: number }): boolean {
  if (e.pointerType !== 'pen') return false
  return e.button === 5 || e.button === 1 || e.button === 2 || ((e.buttons ?? 0) & 32) !== 0
}

/** A scale change beyond this fraction makes the whole gesture a zoom. */
const PINCH_SCALE_BAND = 0.06
/**
 * With finger drawing on, a fingertip that flicks the page is a reader, not a writer: the slide
 * the user meant becomes a scroll (and a page turn, exactly as one finger scrolls in pen-only
 * mode) and the stroke it had begun is dropped. The test is deliberately narrow, because a
 * dropped ink stroke is far more annoying than a missed page turn:
 *
 *   - the contact must travel `FINGER_FLICK_PX` before the flick is even considered;
 *   - within `FINGER_FLICK_MS` of touching down — handwriting runs at an eighth of that pace,
 *     and a measured line at a tenth of it;
 *   - far more vertically than horizontally (`FINGER_FLICK_SLOPE`), which rules out the
 *     horizontal travel of writing and of the scribble-to-erase gesture;
 *   - straight (`FINGER_FLICK_WANDER`), which rules out a zigzag or a letter.
 *
 * So a drawn line would have to be long, fast, straight and vertical all at once to be mistaken
 * for a flick — at which point it is a flick.
 */
const FINGER_FLICK_PX = 150
const FINGER_FLICK_MS = 260
const FINGER_FLICK_SLOPE = 1.5
const FINGER_FLICK_WANDER = 1.35

/** A fingertip stroke that may still turn out to be a page flick (see FINGER_FLICK_PX). */
type FingerFlick = {
  id: number
  /** when the finger touched down */
  t: number
  /** where it touched down */
  x: number
  y: number
  /** the last sample, for the path length */
  lastX: number
  lastY: number
  /** distance travelled along the way: a flick is straight, so this stays near the displacement */
  path: number
}

/** Has this fingertip turned out to be a page flick? (See the constants above.) */
function flickedPage(flick: FingerFlick, e: { clientX: number; clientY: number; timeStamp: number }): boolean {
  if (e.timeStamp - flick.t > FINGER_FLICK_MS) return false
  const dx = e.clientX - flick.x
  const dy = e.clientY - flick.y
  const dist = Math.hypot(dx, dy)
  if (dist < FINGER_FLICK_PX) return false
  if (Math.abs(dy) < FINGER_FLICK_SLOPE * Math.abs(dx)) return false
  return flick.path <= dist * FINGER_FLICK_WANDER
}

/**
 * When the screen shows more device pixels per page unit than the page's own raster holds — a
 * tablet at 2.5 DPR zoomed past ~1.2×, a pinch to 4× on any display — the compositor upscales
 * those layers and the ink goes soft: thin strokes fade to grey, edges step. The cure is not a
 * bigger page raster (a page at 10 device px per unit is 90 megapixels), it is to stop rendering
 * the page and render the part of it the reader can actually see, at the resolution the screen
 * has. Nothing else changes: the same three layers are simply given a *block* of the page to
 * cover instead of the whole of it, so every paint path keeps working in page units.
 *
 * The block carries a margin beyond the visible area so that panning inside it needs neither a
 * re-cut nor a repaint, and it is only re-cut once the reader approaches its edge — a pinch is a
 * stream of changes, so its settle is what re-cuts.
 */
const DETAIL_ENTER = 1.06
/** How much page beyond the visible area a block covers, as a fraction of the visible size. */
const DETAIL_MARGIN = 0.14
/** The visible area must stay this far inside the block before it is worth re-cutting. */
const DETAIL_KEEP = 0.04
/** A zoom change settles for this long before the layers are re-cut at the new scale. */
const DETAIL_SETTLE_MS = 180
/** An upper bound on a block's backing store (device pixels). Only absurd viewports reach it. */
const DETAIL_MAX_PX = 12e6

/** A rectangle of a page, in page units. */
type Rect = { x: number; y: number; w: number; h: number }

/**
 * What one layer covers: a rectangle of the page, and the resolution it is rendered at. Page
 * mode is `{0, 0, pageW, pageH, renderScale}`; detail mode is a block of the page at the
 * display's own device resolution (`zoom * devicePixelRatio`).
 */
type LayerGeom = Rect & {
  /** device px per page unit: the backing store is `w * scale` by `h * scale` */
  scale: number
  /** true when this covers part of the page at the display's resolution rather than all of it */
  detail: boolean
}

/** Is `view` inside `block`, with a band of `DETAIL_KEEP` of the view's size to spare? */
function blockCovers(block: LayerGeom, view: Rect): boolean {
  const kx = view.w * DETAIL_KEEP
  const ky = view.h * DETAIL_KEEP
  return (
    view.x >= block.x + kx &&
    view.y >= block.y + ky &&
    view.x + view.w <= block.x + block.w - kx &&
    view.y + view.h <= block.y + block.h - ky
  )
}

/** A rectangle of the page in the device pixels of a layer: what a canvas has to be cleared. */
function deviceRect(r: Rect, g: LayerGeom): { x: number; y: number; w: number; h: number } {
  return { x: (r.x - g.x) * g.scale, y: (r.y - g.y) * g.scale, w: r.w * g.scale, h: r.h * g.scale }
}

/**
 * What the layers should be showing: the whole page at `renderScale`, or a block of it at the
 * display's resolution. Returns the wanted geometry plus the visible part of the page (null in
 * page mode), which is what the caller compares against the block it is already holding.
 */
function layerFit(
  el: HTMLElement | null,
  props: { zoom: number; renderScale: number; pageW: number; pageH: number },
): { want: LayerGeom; view: Rect | null } {
  const page: LayerGeom = { x: 0, y: 0, w: props.pageW, h: props.pageH, scale: props.renderScale, detail: false }
  const dpr = window.devicePixelRatio || 1
  const want = props.zoom * dpr
  if (!el || want < props.renderScale * DETAIL_ENTER) return { want: page, view: null }
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth || document.documentElement.clientWidth || 1
  const vh = window.innerHeight || document.documentElement.clientHeight || 1
  const left = Math.max(rect.left, 0)
  const top = Math.max(rect.top, 0)
  const right = Math.min(rect.right, vw)
  const bottom = Math.min(rect.bottom, vh)
  if (right - left < 4 || bottom - top < 4) return { want: page, view: null } // off screen
  const z = props.zoom
  const view: Rect = {
    x: (left - rect.left) / z,
    y: (top - rect.top) / z,
    w: (right - left) / z,
    h: (bottom - top) / z,
  }
  // The block is the visible area plus its margin, clipped to the page — and held to a sane
  // allocation. The margin is what gives way first, because the resolution is the part the
  // reader can see; only a viewport too big for any page raster costs any of it.
  const mx0 = view.w * DETAIL_MARGIN
  const my0 = view.h * DETAIL_MARGIN
  let k = 1
  while (k > 0.02 && (view.w + 2 * mx0 * k) * (view.h + 2 * my0 * k) * want * want > DETAIL_MAX_PX) k *= 0.6
  const mx = mx0 * k
  const my = my0 * k
  // whole quarter-units: the same view then always asks for the same block, so a held raster
  // still fits it and the block the reader is in does not churn by fractions
  const q = (v: number) => Math.round(v * 4) / 4
  const x = q(Math.max(0, view.x - mx))
  const y = q(Math.max(0, view.y - my))
  const w = q(Math.min(props.pageW, view.x + view.w + mx) - x)
  const h = q(Math.min(props.pageH, view.y + view.h + my) - y)
  const area = Math.max(1, (view.w + 2 * mx) * (view.h + 2 * my))
  return {
    want: { x, y, w, h, scale: Math.min(want, Math.sqrt(DETAIL_MAX_PX / area)), detail: true },
    view,
  }
}

/** Two fingers have to travel this far before the gesture is called pan or scroll. */
const SWIPE_LOCK_PX = 20
/** While the stylus is down only a *deliberate* two-finger gesture takes the page over. */
const TAKEOVER_MOVE_PX = 28
const TAKEOVER_SCALE = 0.15

const ACCENT = '#1f6feb'

/** What the page says when draw-and-hold snaps a loop into a shape. */
const HELD_SHAPE_LABEL: Record<'rect' | 'ellipse' | 'triangle', string> = {
  rect: 'Snapped to rectangle',
  ellipse: 'Snapped to ellipse',
  triangle: 'Snapped to triangle',
}

/** What the committed ink canvas currently shows; stroke commits append onto it. */
interface InkShown {
  strokes: Stroke[]
  selection: string
  rs: number
  zoom: number
  pageId: string
  w: number
  h: number
  /** the layer geometry it was painted with: a re-cut means a full repaint (see LayerGeom) */
  geom: LayerGeom
}

const selKey = (ids: string[]): string => ids.join(',')

export default function PageView(props: PageViewProps) {
  const propsRef = useRef(props)
  propsRef.current = props

  const wrapperRef = useRef<HTMLDivElement>(null)
  const bgRef = useRef<HTMLCanvasElement>(null)
  const inkRef = useRef<HTMLCanvasElement>(null)
  const liveRef = useRef<HTMLCanvasElement>(null)
  /**
   * The part of the live overlay that holds something, in device pixels. The overlay is
   * page-sized, so clearing all of it on every frame is what a tablet cannot afford; the
   * overlay clears only this rectangle instead. Null means the layer holds nothing.
   */
  const liveDirtyRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null)
  /** the same, for the laser trail's own layer */
  const laserDirtyRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null)
  const textRef = useRef<HTMLDivElement>(null)
  /** the PDF's text items per page, so switching tools does not re-read the document */
  const textCacheRef = useRef(new Map<string, TextSpan[]>())

  const modeRef = useRef<PointerMode>(null)
  /** pointerId that owns the active mode: stray contacts must not drive or end it */
  const modePointerRef = useRef<number | null>(null)
  const drawPtsRef = useRef<Point[]>([])
  /** CurvedBuilder for Catmull-Rom spline stroke construction (pen tool only) */
  const curvedBuilderRef = useRef<CurvedBuilder | null>(null)
  const prevPtRef = useRef<{ x: number; y: number } | null>(null)
  /** the straight edge this stroke is locked to, if it began on the ruler's drawing edge */
  const rulerLockRef = useRef<RulerLock | null>(null)
  /** recent samples for the sliding-window velocity estimate (see `widthFactor`) */
  const speedHistRef = useRef<Array<{ t: number; x: number; y: number }>>([])
  const speedRef = useRef(0)
  const heldRef = useRef(false)
  const holdTimerRef = useRef<number | null>(null)
  const eraseHitsRef = useRef<Stroke[]>([])
  /** The lasso being drawn: the path the hand has traced, in page units. */
  const marqueeRef = useRef<Point[] | null>(null)
  /** The resize/rotate in flight (see the select branch of handlePointerDown). */
  const transformRef = useRef<{
    handle: SelHandle
    box: Bounds
    /** the point that stays put: the opposite corner, or the centre for a rotation */
    anchor: { x: number; y: number }
    /** where the dragged corner started (page units) */
    start: Point
    angle0: number
    strokes: Stroke[]
  } | null>(null)
  /** the reshaped strokes from the last move, committed when the pointer lifts */
  const transformOutRef = useRef<Stroke[] | null>(null)
  const moveRef = useRef<{ x0: number; y0: number; dx: number; dy: number; ids: Set<string> } | null>(null)
  const panRef = useRef<{ x0: number; y0: number } | null>(null)
  const touchesRef = useRef<Map<number, Contact>>(new Map())
  const pinchRef = useRef<PinchBase | null>(null)
  const penDownRef = useRef(false)
  /**
   * The pen pointer that actually owns the page. A resting palm is sometimes delivered *as* a
   * pen and then cancelled or re-sent as touch when the digitizer reclassifies it, so only the
   * contact whose id is registered here may release the page — otherwise the palm's cancel
   * would hand the page to the next fingertip while the real pen is still writing.
   */
  const penPointerRef = useRef<number | null>(null)
  /** Two fingers are down while the stylus writes: armed, but not yet taking over. */
  const pendPinchRef = useRef<{ dist0: number; cx0: number; cy0: number } | null>(null)
  /** A two-finger gesture that has scaled is a zoom for its whole lifetime. */
  const scaledRef = useRef(false)
  /** Pan vs scroll intent for the current two-finger gesture (0 = undecided). */
  const swipeRef = useRef<0 | 1 | 2>(0)
  const scrollRef = useRef<{ x: number; y: number } | null>(null)
  /** A fingertip stroke that may turn out to be a page flick (see flickedPage). */
  const flickRef = useRef<FingerFlick | null>(null)
  /** Contacts that have moved since the last two-finger sample (see evalTouchGesture). */
  const touchMovedRef = useRef<Set<number>>(new Set())
  /** candidate two/three-finger tap (see trackTapDown / finishTap) */
  const tapRef = useRef<TapCandidate | null>(null)
  /** the stylus side button was already handled for the current hover */
  const penBtnRef = useRef(false)
  const touchRafRef = useRef<number | null>(null)
  /** Narrowest touch contact seen, used to scale the palm threshold to the device. */
  const fingerWRef = useRef(0)
  const drawToolRef = useRef<'pen' | 'highlighter' | 'shape'>('pen')
  /** the shape being dragged, captured when the drag starts */
  const drawShapeRef = useRef<ShapeKind>('rect')
  const drawSettingsRef = useRef<PenSettings>({ color: '#111111', width: 2.4, type: 'ballpoint' })
  /** where the Text tool was pressed, so a tap that does not travel can open or make a box */
  const textTapRef = useRef<{ x: number; y: number; id: number } | null>(null)
  const [editor, setEditor] = useState<TextEditor | null>(null)
  const editorRef = useRef<TextEditor | null>(null)
  editorRef.current = editor
  /** pending animation frame that repaints the in-progress stroke on the live layer */
  const liveRafRef = useRef<number | null>(null)
  /** always the current `paintLive`, so pointer handlers can repaint without a cycle */
  const paintLiveRef = useRef<() => void>(() => {})
  /** the laser pointer's trail: page units and the time each sample arrived */
  const laserPtsRef = useRef<LaserPoint[]>([])
  /** when the laser's pointer last lifted — the moment its fade clock starts (null while down) */
  const laserLiftedRef = useRef<number | null>(null)
  /** the laser canvas exists only while the laser tool is in hand */
  const laserRef = useRef<HTMLCanvasElement | null>(null)
  /** pending animation frame that keeps the laser trail fading */
  const laserRafRef = useRef<number | null>(null)
  /** always the current `paintLaser`, so the fade loop and the handlers share one frame */
  const paintLaserRef = useRef<() => void>(() => {})
  /** modifiers held down during a Shape-tool drag (shift squares it, alt grows it from the centre) */
  const dragModsRef = useRef<ShapeDrag>({})
  /** what the committed ink canvas currently shows (see the ink paint effect) */
  const inkShownRef = useRef<InkShown | null>(null)

  const cssW = props.pageW
  const cssH = props.pageH
  const rs = props.renderScale
  /**
   * The block of the page the layers are covering at the display's own resolution, when the
   * page's raster cannot keep up (see LayerGeom). Null means the layers hold the whole page.
   */
  const [block, setBlock] = useState<LayerGeom | null>(null)
  /** The page's own geometry. One identity per page/scale: stroke commits compare against it. */
  const pageGeom: LayerGeom = useMemo(
    () => ({ x: 0, y: 0, w: cssW, h: cssH, scale: rs, detail: false }),
    [cssW, cssH, rs],
  )
  /** What the canvases are sized and painted with: the block, or the page at `renderScale`. */
  const geom: LayerGeom = block ?? pageGeom
  const geomRef = useRef(geom)
  geomRef.current = geom
  const devW = Math.max(1, Math.round(geom.w * geom.scale))
  const devH = Math.max(1, Math.round(geom.h * geom.scale))

  /**
   * Re-cut the layers if what they cover no longer matches what the reader is looking at. A held
   * block that still covers the visible area is kept as it is: panning inside the block needs no
   * re-cut, no repaint, and no trip through the PDF renderer.
   */
  const refitLayers = useCallback(() => {
    const { want, view } = layerFit(wrapperRef.current, propsRef.current)
    const cur = geomRef.current
    if (cur.detail && want.detail && cur.scale === want.scale && view && blockCovers(cur, view)) return
    if (
      cur.detail === want.detail &&
      cur.scale === want.scale &&
      cur.x === want.x &&
      cur.y === want.y &&
      cur.w === want.w &&
      cur.h === want.h
    )
      return
    setBlock(want.detail ? want : null)
  }, [])

  // A pan (or a page turn) re-cuts at once: the layout has to keep up with the finger, or the
  // part of the page being panned into is covered by nothing at all.
  useEffect(() => {
    refitLayers()
  }, [props.pan, props.pageW, props.pageH, props.page.id, refitLayers])

  // A zoom — and the raster scale it settles into — re-cuts once it stops: a pinch is a stream
  // of changes, and re-cutting on each of them would allocate a canvas per frame.
  useEffect(() => {
    const t = window.setTimeout(refitLayers, DETAIL_SETTLE_MS)
    return () => window.clearTimeout(t)
  }, [props.zoom, props.renderScale, refitLayers])

  /* --------------------- the selection box and its grips --------------------- */

  /** The box the select tool draws around the given strokes, padded clear of the ink. */
  const selBox = useCallback((strokes: Stroke[], zoom: number): Bounds | null => {
    const b = strokesBounds(strokes)
    if (!b) return null
    const u = 1 / zoom
    return { minX: b.minX - 6 * u, minY: b.minY - 6 * u, maxX: b.maxX + 6 * u, maxY: b.maxY + 6 * u }
  }, [])

  /** The same box as a rectangle of the page: what the live layer has to clear. */
  const selBoundsRect = useCallback((b: Bounds, zoom: number): Rect => {
    // the grips and the rotate stem reach a little past the box itself
    const u = 1 / zoom
    const pad = 14 * u
    return { x: b.minX - pad, y: b.minY - pad, w: b.maxX - b.minX + pad * 2, h: b.maxY - b.minY + pad * 2 }
  }, [])

  /** Which grip, if any, is under this point (page units). */
  const handleAt = useCallback((pt: Point, b: Bounds, zoom: number): SelHandle | null => {
    const u = 1 / zoom
    const tol = 11 * u
    const corners: Array<[SelHandle, number, number]> = [
      ['nw', b.minX, b.minY],
      ['ne', b.maxX, b.minY],
      ['sw', b.minX, b.maxY],
      ['se', b.maxX, b.maxY],
    ]
    for (const [id, x, y] of corners) {
      if (Math.abs(pt.x - x) <= tol && Math.abs(pt.y - y) <= tol) return id
    }
    const rx = (b.minX + b.maxX) / 2
    const ry = b.minY - ROTATE_OFFSET_PX * u
    return Math.hypot(pt.x - rx, pt.y - ry) <= tol * 1.3 ? 'rot' : null
  }, [])

  /** The corner a resize pivots on (the one opposite the grip), or the box centre. */
  const anchorFor = useCallback((handle: SelHandle, b: Bounds): { x: number; y: number } => {
    switch (handle) {
      case 'nw':
        return { x: b.maxX, y: b.maxY }
      case 'ne':
        return { x: b.minX, y: b.maxY }
      case 'sw':
        return { x: b.maxX, y: b.minY }
      case 'se':
        return { x: b.minX, y: b.minY }
      default:
        return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 }
    }
  }, [])

  /** The dashed box, four corner grips and the rotate stem, at screen-constant size. */
  const drawSelChrome = useCallback((ctx: CanvasRenderingContext2D, b: Bounds, zoom: number) => {
    const u = 1 / zoom
    ctx.save()
    ctx.strokeStyle = ACCENT
    ctx.lineWidth = 1.4 * u
    ctx.setLineDash([6 * u, 5 * u])
    ctx.strokeRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY)
    ctx.setLineDash([])
    const s = 9 * u
    ctx.fillStyle = '#ffffff'
    for (const [x, y] of [
      [b.minX, b.minY],
      [b.maxX, b.minY],
      [b.minX, b.maxY],
      [b.maxX, b.maxY],
    ] as const) {
      ctx.beginPath()
      ctx.rect(x - s / 2, y - s / 2, s, s)
      ctx.fill()
      ctx.stroke()
    }
    const rx = (b.minX + b.maxX) / 2
    const ry = b.minY - ROTATE_OFFSET_PX * u
    ctx.beginPath()
    ctx.moveTo(rx, b.minY)
    ctx.lineTo(rx, ry)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(rx, ry, 6 * u, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.restore()
  }, [])

  /**
   * The strokes as they stand under the pointer during a drag: recomputed from the original
   * strokes on every move, so a long drag never accumulates rounding drift. Rotations snap
   * within ~4° of a 15° step, which is what makes a wobbly hand-drawn diagram straight again.
   */
  const transformFrom = useCallback(
    (
      tr: {
        handle: SelHandle
        anchor: { x: number; y: number }
        start: Point
        angle0: number
        strokes: Stroke[]
      },
      pt: Point,
    ): Stroke[] => {
      if (tr.handle === 'rot') {
        const a = Math.atan2(pt.y - tr.anchor.y, pt.x - tr.anchor.x) - tr.angle0
        const step = Math.PI / 12
        const snapped = Math.round(a / step) * step
        return rotateStrokes(tr.strokes, tr.anchor.x, tr.anchor.y, Math.abs(a - snapped) < 0.07 ? snapped : a)
      }
      const dx0 = tr.start.x - tr.anchor.x
      const dy0 = tr.start.y - tr.anchor.y
      const sx = dx0 === 0 ? 1 : (pt.x - tr.anchor.x) / dx0
      const sy = dy0 === 0 ? 1 : (pt.y - tr.anchor.y) / dy0
      return scaleStrokes(tr.strokes, tr.anchor.x, tr.anchor.y, sx, sy)
    },
    [],
  )

  /* ---------------- drawing helpers ---------------- */

  const paintInkFull = useCallback(
    (opts?: { excludeIds?: Set<string>; override?: Stroke[] }) => {
      const canvas = inkRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const P = propsRef.current
      // the layer's own geometry: the whole page at `renderScale`, or the visible block of it
      // at the display's resolution when the page raster cannot keep up (see LayerGeom)
      const g = geomRef.current
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.setTransform(g.scale, 0, 0, g.scale, -g.x * g.scale, -g.y * g.scale)
      // A block shows part of the page, so only the ink that can be seen in it is worth
      // drawing: on an ink-heavy page that is the difference between a repaint that costs
      // nothing and one that walks every stroke on the sheet — which is what a zoom settles
      // into, over and over.
      const view = g.detail ? { x: g.x, y: g.y, w: g.w, h: g.h } : null
      for (const s of opts?.override ?? P.page.strokes) {
        if (opts?.excludeIds?.has(s.id)) continue
        if (view) {
          const b = strokeBounds(s)
          if (b && (b.maxX < view.x || b.minX > view.x + view.w || b.maxY < view.y || b.minY > view.y + view.h)) continue
        }
        drawStroke(ctx, s)
      }
      const selected = P.page.strokes.filter((s) => P.selection.includes(s.id))
      if (selected.length && !opts?.excludeIds && !opts?.override) {
        const b = selBox(selected, P.zoom)
        if (b) drawSelChrome(ctx, b, P.zoom)
      }
      // Recording what the canvas shows lets stroke commits append instead of repainting the
      // whole page. Preview passes (eraser, drag) render a subset of the strokes, so they
      // deliberately invalidate the record and force the next pass to repaint fully.
      inkShownRef.current =
        opts?.excludeIds || opts?.override
          ? null
          : {
            strokes: P.page.strokes,
            selection: selKey(P.selection),
            rs: g.scale,
            zoom: P.zoom,
            pageId: P.page.id,
            w: canvas.width,
            h: canvas.height,
            geom: g,
          }
    },
    [selBox, drawSelChrome],
  )

  /**
   * Clears the live overlay and cancels any queued repaint. Returns the context with the page
   * transform (`renderScale`) applied, because every caller draws into the overlay right after
   * clearing: the in-progress stroke, the eraser ring, the marquee and the drag preview.
   * Leaving the context at identity after clearing — as this used to — drew live ink at
   * 1/renderScale scale in the page's top-left corner on any high-DPR screen (tablet), while
   * the committed ink landed under the pen.
   *
   * `bounds` is the part of the page the caller is about to draw into. The overlay is
   * page-sized — on a tablet in fill mode that is millions of pixels — and clearing all of it
   * means the compositor is handed the whole sheet again on every frame, which is what a
   * tablet cannot afford: the ink under the nib arrives in bursts instead of following the
   * pen. So the overlay remembers what it painted last time and clears only that. A caller
   * that does not say what it will draw clears the whole layer, which is always safe.
   */
  const clearLive = useCallback((bounds?: Rect): CanvasRenderingContext2D | null => {
    if (liveRafRef.current !== null) {
      cancelAnimationFrame(liveRafRef.current)
      liveRafRef.current = null
    }
    const canvas = liveRef.current
    if (!canvas) return null
    // A plain, synchronised context on purpose. The overlay used to ask for
    // `{ desynchronized: true }` — the browser's low-latency canvas path — to shave a couple of
    // milliseconds off the ink under a moving nib. That path is composited straight from the
    // display pipeline and is fragile on real tablets: when the canvas gets a new backing store
    // (a fingertip takes the page over as a pinch mid-stroke, zoom changes the render scale) the
    // layer can be presented as an uninitialised black frame covering the whole page, with the
    // committed ink hidden underneath it. The look-ahead tail is what buys the latency feel, so
    // the overlay stays a boring, synchronised canvas.
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    const dirty = liveDirtyRef.current
    if (dirty) {
      // only what was painted last time, with a hair to spare so a rounded edge leaves no rim
      ctx.clearRect(dirty.x - 2, dirty.y - 2, dirty.w + 4, dirty.h + 4)
    } else if (!bounds) {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
    }
    // The layer holds nothing outside this rectangle from now on: the next pass clears it and
    // nothing else (null means "empty", so the next pass need not clear at all).
    liveDirtyRef.current = bounds ? deviceRect(bounds, geomRef.current) : null
    // Every caller draws right after clearing, so nothing a previous pass left behind — blend
    // mode, alpha, filter — may leak into the next stroke.
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.setLineDash([])
    if (typeof (ctx as { filter?: unknown }).filter === 'string') ctx.filter = 'none'
    // The overlay carries the live pass of whichever geometry the layers are at: the page at
    // `renderScale`, or the visible block of it at the display's resolution (see LayerGeom).
    const g = geomRef.current
    ctx.setTransform(g.scale, 0, 0, g.scale, -g.x * g.scale, -g.y * g.scale)
    return ctx
  }, [])

  /**
   * Paints the in-progress stroke onto the overlay. Drawing the whole stroke as one path
   * (instead of one shape per pointer event) is what keeps stylus ink seamless: per-event
   * shapes leave antialiased seams that read as white flecks inside the stroke. Repainting all
   * of it is cheap — a long stroke costs well under a millisecond at tablet resolution — so
   * there is nothing to gain from tracking the moving tail, and a translucent nib would show
   * the joins if we did.
   *
   * The geometry is the committed one minus the last couple of points (`liveStrokeGeometry`),
   * so what is on the page while the pen is down is exactly what stays there: no prediction to
   * advance and retract, nothing re-smoothed under the nib from one frame to the next.
   */
  const paintLive = useCallback(() => {
    if (modeRef.current !== 'draw') return
    const pts = drawPtsRef.current
    if (!pts.length) return
    const settings = drawSettingsRef.current
    const tool = drawToolRef.current
    const P = propsRef.current
    // the part of the page the live pass touches: the stroke itself (as wide as the nib can
    // lay it, not as wide as it is set), and the readout bubble beside the nib when the stroke
    // runs along the ruler
    const room = rulerLockRef.current ? 130 / Math.max(P.zoom, 0.01) : 0
    const nib = tool === 'pen' ? NIB_PROFILES[settings.type ?? 'ballpoint'].scale : 1
    const pad = (settings.width * nib * 1.6) / 2 + 3 + room
    const b = pointsBounds(pts, pad)
    if (!b) return
    const bounds: Rect = { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }
    const ctx = clearLive(bounds)
    if (!ctx) return
    if (tool === 'shape') {
      // the shape as it would land: the two ends of the drag are its corners
      const [a, b2] = pts
      if (!a || !b2) return
      if (Math.hypot(b2.x - a.x, b2.y - a.y) < SHAPE_MIN_DRAG) {
        ctx.save()
        ctx.strokeStyle = 'rgba(31,111,235,0.5)'
        ctx.lineWidth = 1 / P.zoom
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b2.x, b2.y)
        ctx.stroke()
        ctx.restore()
        return
      }
      for (const s of shapeStrokes(drawShapeRef.current, a, b2, settings, dragModsRef.current)) drawStroke(ctx, s)
      return
    }

    // Use CurvedBuilder for pen tool live preview (Catmull-Rom splines)
    if (tool === 'pen' && curvedBuilderRef.current) {
      // Set up the pen style for the builder drawing
      ctx.save()
      ctx.strokeStyle = settings.color
      ctx.lineWidth = settings.width
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      curvedBuilderRef.current.draw(ctx)
      ctx.restore()
    } else {
      const live: Stroke = {
        id: 'live',
        tool,
        color: settings.color,
        width: settings.width,
        pen: tool === 'pen' ? settings.type : undefined,
        points: pts,
      }
      drawStroke(ctx, live, liveStrokeGeometry(live))
    }
    // A stroke running along the ruler reports what it measures: how long it has come, and at
    // what angle, on the layer that already follows the nib. Only a locked stroke is measured —
    // a free line is not asking for numbers.
    const lock = rulerLockRef.current
    if (lock && pts.length > 1) {
      const a = pts[0]
      const b = pts[pts.length - 1]
      const len = Math.hypot(b.x - a.x, b.y - a.y)
      drawReadout(
        ctx,
        b.x,
        b.y,
        readoutText(len, lineAngleDeg(b.x - a.x, b.y - a.y), P.ruler.imperial),
        P.zoom,
        settings.color,
        { w: P.pageW, h: P.pageH },
      )
    }
  }, [clearLive])

  /** Repaints the in-progress stroke once per animation frame, which is once per screen frame. */
  const scheduleLive = useCallback(() => {
    if (liveRafRef.current !== null) return
    liveRafRef.current = requestAnimationFrame(() => {
      liveRafRef.current = null
      paintLive()
    })
  }, [paintLive])
  paintLiveRef.current = paintLive

  /** Repaints the laser trail once per animation frame while there is anything left of it. */
  const scheduleLaser = useCallback(() => {
    if (laserRafRef.current !== null) return
    laserRafRef.current = requestAnimationFrame(() => {
      laserRafRef.current = null
      paintLaserRef.current()
    })
  }, [])

  /**
   * Paints the laser trail and keeps its fade running. While the pointer is down the trail does
   * not fade at all: it is a live line, redrawn each frame so it follows the pointer. The lift
   * starts one fade clock for the whole trail — it dims together and is gone `fade` seconds
   * later — so the loop runs until that clock has run out and then leaves the canvas clean.
   */
  const paintLaser = useCallback(() => {
    const now = performance.now()
    const lifted = laserLiftedRef.current
    const fade = Math.max(0.2, propsRef.current.laser.fade) * 1000
    let pts = laserPtsRef.current
    if (lifted !== null && now - lifted >= fade) laserPtsRef.current = pts = []
    const canvas = laserRef.current
    if (canvas) {
      const ctx = canvas.getContext('2d')
      if (ctx) {
        // the same geometry the ink layers are at, so the trail sits on the page
        const g = geomRef.current
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        // only the trail's own rectangle: the layer is page-sized, and handing the compositor
        // the whole sheet again on every frame is what a tablet cannot afford
        const dirty = laserDirtyRef.current
        if (dirty) ctx.clearRect(dirty.x - 2, dirty.y - 2, dirty.w + 4, dirty.h + 4)
        else ctx.clearRect(0, 0, canvas.width, canvas.height)
        // the trail's own reach: the beam, and the glow at the tip
        const reach = Math.max(2, propsRef.current.laser.tailWidth) * 0.95 + 4
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (const p of pts) {
          if (p.x < minX) minX = p.x
          if (p.y < minY) minY = p.y
          if (p.x > maxX) maxX = p.x
          if (p.y > maxY) maxY = p.y
        }
        laserDirtyRef.current = Number.isFinite(minX)
          ? deviceRect({ x: minX - reach, y: minY - reach, w: maxX - minX + reach * 2, h: maxY - minY + reach * 2 }, g)
          : null
        ctx.setTransform(g.scale, 0, 0, g.scale, -g.x * g.scale, -g.y * g.scale)
        drawLaser(ctx, pts, propsRef.current.laser, now, lifted)
      }
    }
    if (pts.length) scheduleLaser()
  }, [scheduleLaser])
  paintLaserRef.current = paintLaser

  /** Drop the trail and stop its fade: the tool changed, or the page did. */
  const clearLaser = useCallback(() => {
    laserPtsRef.current = []
    laserLiftedRef.current = null
    if (laserRafRef.current !== null) {
      cancelAnimationFrame(laserRafRef.current)
      laserRafRef.current = null
    }
    const canvas = laserRef.current
    const ctx = canvas?.getContext('2d')
    if (canvas && ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      const dirty = laserDirtyRef.current
      if (dirty) ctx.clearRect(dirty.x - 2, dirty.y - 2, dirty.w + 4, dirty.h + 4)
      else ctx.clearRect(0, 0, canvas.width, canvas.height)
      laserDirtyRef.current = null
    }
  }, [])

  useEffect(() => {
    // a trail belongs to the page it was drawn on and to the tool that drew it: switching away
    // ends it rather than leaving stale light hanging over another page
    clearLaser()
  }, [clearLaser, props.page.id, props.tool])

  // A layout effect, not a plain one: the ink is on the canvas before the browser paints, so a
  // page turn slides in a sheet that already has its writing on it. Painted after the paint, the
  // sheet arrives blank and fills in a frame later — the lag a reader sees as a stutter.
  useLayoutEffect(() => {
    const canvas = inkRef.current
    const shown = inkShownRef.current
    const sel = selKey(props.selection)
    // Writing appends a stroke. Repainting every stroke on the page for that is what made
    // fresh ink show up seconds late on ink-heavy pages, so an append is drawn straight onto
    // the existing canvas. Anything else — undo, erase, move, zoom, resize, page switch, a
    // preview pass — falls through to a full repaint.
    const added = shown ? props.page.strokes.slice(shown.strokes.length) : []
    const appendOnly =
      !!shown &&
      !!canvas &&
      added.length > 0 &&
      added.length <= 4 &&
      shown.pageId === props.page.id &&
      shown.geom === geomRef.current &&
      shown.rs === props.renderScale &&
      shown.zoom === props.zoom &&
      shown.w === canvas.width &&
      shown.h === canvas.height &&
      shown.selection === sel &&
      shown.strokes.every((s, i) => props.page.strokes[i] === s)
    if (appendOnly && canvas && shown) {
      const ctx = canvas.getContext('2d')
      if (ctx) {
        const g = shown.geom
        ctx.setTransform(g.scale, 0, 0, g.scale, -g.x * g.scale, -g.y * g.scale)
        for (const s of added) drawStroke(ctx, s)
        inkShownRef.current = { ...shown, strokes: props.page.strokes, selection: sel }
        return
      }
    }
    paintInkFull()
  }, [paintInkFull, props.page.strokes, props.page.id, props.selection, props.renderScale, props.zoom, props.pageW, props.pageH, block])

  useEffect(() => {
    // A page's pictures are decoded once per session and cached in `ink/image.ts`. When one
    // arrives after the page has already been painted, the ink layer is repainted so the
    // picture lands in its frame instead of sitting there as an empty one.
    let cancelled = false
    void (async () => {
      const arrived = await ensurePictures(props.page.strokes)
      if (cancelled || !arrived) return
      inkShownRef.current = null
      paintInkFull()
    })()
    return () => {
      cancelled = true
    }
  }, [ensurePictures, paintInkFull, props.page.strokes, props.page.id])

  // The paper and the document behind it, painted before the browser paints: a page that
  // arrives with its document on it, not a blank sheet that fills in a frame later.
  useLayoutEffect(() => {
    let cancelled = false
    void (async () => {
      const canvas = bgRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const turn = props.page.pdfRotate ?? 0
      const g = geomRef.current
      if (!g.detail) {
        await paintPageBackground(
          ctx,
          props.pageW,
          props.pageH,
          g.scale,
          props.page.template,
          props.pdf,
          props.page.pdfPageIndex,
          props.color,
          'page',
          turn,
        )
        return
      }
      // The block: paper first, then the page. The page's own raster (whatever page mode left in
      // the cache) is stretched underneath the block's display-resolution render, so zooming in
      // sharpens the page rather than blanking it — and so a pan into fresh block never shows an
      // empty sheet while pdf.js works.
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.setTransform(g.scale, 0, 0, g.scale, -g.x * g.scale, -g.y * g.scale)
      paintTemplate(ctx, props.pageW, props.pageH, props.page.template, props.color)
      const pdf = props.pdf
      const idx = props.page.pdfPageIndex
      if (!pdf || idx === undefined) return
      const base = peekPageRaster(pdf, idx, props.pageW, props.pageH, props.renderScale, turn)
      if (base) ctx.drawImage(base, 0, 0, props.pageW, props.pageH)
      const sharp = await rasterizeBlock(pdf, idx, props.pageW, props.pageH, g.x, g.y, g.w, g.h, g.scale, turn)
      if (!sharp || cancelled) return
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(sharp, 0, 0)
    })()
    return () => {
      cancelled = true
    }
  }, [
    props.page.template,
    props.color,
    props.page.pdfPageIndex,
    props.page.pdfRotate,
    props.pdf,
    props.renderScale,
    props.pageW,
    props.pageH,
    block,
  ])

  /**
   * A zoom — a pinch taking the page over from the stylus, `fit`, or the arrow keys — changes
   * `devW`/`devH`, and every canvas gets a fresh backing store. The ink and background layers
   * repaint through their own effects above; the overlay is otherwise painted only by pointer
   * events, so it must be cleared (or, mid-stroke, repainted) from here. A page that is left
   * showing whatever a reallocated buffer happens to hold is how a tablet ends up looking at a
   * black rectangle it cannot write on.
   */
  useEffect(() => {
    if (modeRef.current === 'draw') paintLiveRef.current()
    else clearLive()
  }, [block, devW, devH, clearLive])

  /* ---------------- gesture / stroke utilities ---------------- */

  const toPage = useCallback((clientX: number, clientY: number) => {
    // the wrapper, not the ink canvas: zoomed in, the layers cover a block of the page at the
    // display's resolution, and the ink canvas is only the size of that block
    const el = wrapperRef.current
    if (!el) return { x: 0, y: 0, w: 1 }
    const rect = el.getBoundingClientRect()
    const scale = rect.width / propsRef.current.pageW
    return { x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale, w: 1 }
  }, [])

  const clearHoldTimer = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
  }

  const armHoldTimer = () => {
    clearHoldTimer()
    holdTimerRef.current = window.setTimeout(() => {
      heldRef.current = true
    }, 550)
  }

  /**
   * The width factor for one sample: the stylus's own pressure (0.5 — a neutral touch — for a
   * mouse or a finger, which report none) and a smoothed velocity, handed to the nib profile
   * the reader picked. A fineliner keeps its weight whatever the pressure does; a fountain
   * nib lives on it. That is why the picker feels like eight pens and not one pen with eight
   * icons.
   */
  const widthFactor = (ev: PointerEvent): number => {
    const pressure = ev.pointerType === 'pen' && ev.pressure > 0 ? ev.pressure : 0.5
    // Velocity over a short sliding time window: per-event deltas spike whenever the
    // digitizer repeats a timestamp or batches samples, which showed up as alternating
    // thick/thin "patches" inside a stroke.
    const hist = speedHistRef.current
    hist.push({ t: ev.timeStamp, x: ev.clientX, y: ev.clientY })
    const cutoff = ev.timeStamp - 70
    while (hist.length > 2 && hist[0].t < cutoff) hist.shift()
    if (hist.length > 32) hist.splice(0, hist.length - 32)
    let travel = 0
    for (let i = 1; i < hist.length; i++) {
      travel += Math.hypot(hist[i].x - hist[i - 1].x, hist[i].y - hist[i - 1].y)
    }
    const span = Math.max(hist[hist.length - 1].t - hist[0].t, 8)
    const speed = travel / span // CSS px per ms
    const prev = speedRef.current
    // fast attack, slow release, so a flick thins the line but it recovers smoothly
    speedRef.current = speed > prev ? prev + (speed - prev) * 0.5 : prev + (speed - prev) * 0.18
    return nibWidthFactor(drawSettingsRef.current.type ?? 'ballpoint', pressure, speedRef.current)
  }

  const commitRemove = useCallback(
    (hits: Stroke[]) => {
      const P = propsRef.current
      if (!hits.length) return
      const hitIds = new Set(hits.map((s) => s.id))
      const entries = P.page.strokes
        .map((s, index) => ({ s, index }))
        .filter(({ s }) => hitIds.has(s.id))
        .map(({ s, index }) => ({ stroke: s, index }))
      const next = P.page.strokes.filter((s) => !hitIds.has(s.id))
      P.onCommit(next, { kind: 'removeStrokes', pageId: P.page.id, entries })
    },
    [],
  )

  const eraseAt = useCallback(
    (x: number, y: number, radius: number) => {
      const P = propsRef.current
      const hits = eraseHitsRef.current
      let added = false
      const hitIds = new Set(hits.map((s) => s.id))
      for (const s of P.page.strokes) {
        if (hitIds.has(s.id)) continue
        if (P.eraserHighlighterOnly && s.tool !== 'highlighter') continue
        if (strokeHit(s, x, y, radius)) {
          hits.push(s)
          added = true
        }
      }
      if (added) {
        paintInkFull({ excludeIds: new Set(hits.map((s) => s.id)) })
      }
    },
    [paintInkFull],
  )

  /* ------------------------ the partial (pixel) eraser ----------------------- */

  const partialRef = useRef<PartialErase | null>(null)

  /** One step of the partial eraser: cut every stroke the swipe just crossed and show the cut. */
  const trimPartialErase = useCallback(
    (step: Point[]) => {
      const S = partialRef.current
      const P = propsRef.current
      if (!S || !step.length || S.pageId !== P.page.id) return
      const only = P.eraserHighlighterOnly
      let changed = false
      const out: Stroke[] = []
      for (const s of S.current) {
        if (only && s.tool !== 'highlighter') {
          out.push(s)
          continue
        }
        const pieces = trimStroke(s, step, S.radius)
        if (pieces.length === 1 && pieces[0] === s) {
          out.push(s)
          continue
        }
        changed = true
        const from = S.lineage.get(s.id) ?? s.id
        if (!S.before.has(from)) S.before.set(from, s)
        for (const piece of pieces) S.lineage.set(piece.id, from)
        out.push(...pieces)
      }
      if (!changed) return
      S.current = out
      paintInkFull({ override: out })
    },
    [paintInkFull],
  )

  /** Lift: the swipe becomes one undo entry — the strokes that were cut out, the pieces left. */
  const commitPartialErase = useCallback(() => {
    const S = partialRef.current
    partialRef.current = null
    if (!S || !S.before.size) return
    const P = propsRef.current
    if (S.pageId !== P.page.id) return
    const before = [...S.before.values()].map((s) => ({
      stroke: s,
      index: P.page.strokes.findIndex((o) => o.id === s.id),
    }))
    const after = S.current
      .map((s, index) => ({ stroke: s, index }))
      .filter(({ stroke }) => {
        const from = S.lineage.get(stroke.id)
        return from !== undefined && from !== stroke.id
      })
    P.onCommit(S.current, { kind: 'cutStrokes', pageId: S.pageId, before, after })
  }, [])

  /* ---------------- text boxes ---------------- */

  /** Open the editor over an existing box, or over a new one at a point on the page. */
  const openEditor = useCallback((box: TextEditor) => {
    clearLive()
    setEditor(box)
  }, [clearLive])

  const closeEditor = useCallback(() => {
    editorRef.current = null
    setEditor(null)
  }, [])

  /**
   * Write what is in the editor: a new box becomes a stroke, an edited one replaces the old
   * words, and a box emptied out is removed from the page. Each is a single undo. The ref is
   * cleared first, so a commit that is triggered twice (a press that also blurs the box)
   * cannot write the same words in twice.
   */
  const commitEditor = useCallback(() => {
    const ed = editorRef.current
    if (!ed) return
    editorRef.current = null
    setEditor(null)
    const P = propsRef.current
    const page = P.page
    if (!ed.stroke) {
      if (!ed.value.trim()) return // nothing was typed: leave no empty box behind
      const fresh = textStrokeAt(ed.x, ed.y, { color: ed.color, size: ed.size, font: ed.font })
      const written = withTextContent(fresh, ed.value)
      P.onCommit([...page.strokes, written], { kind: 'addStroke', pageId: page.id, stroke: written })
      return
    }
    const current = page.strokes.find((s) => s.id === ed.stroke?.id)
    if (!current?.text) return
    if (!ed.value.trim()) {
      const entries = page.strokes
        .map((s, index) => ({ stroke: s, index }))
        .filter(({ stroke }) => stroke.id === current.id)
      P.onCommit(
        page.strokes.filter((s) => s.id !== current.id),
        { kind: 'removeStrokes', pageId: page.id, entries },
      )
      return
    }
    if (ed.value === current.text.content) return
    P.onTransformStrokes([current], [withTextContent(current, ed.value)])
  }, [])

  /** The words under a point, if any (a hit on the box, not just on its baseline). */
  const textAt = useCallback((x: number, y: number): Stroke | null => {
    const strokes = propsRef.current.page.strokes
    for (let i = strokes.length - 1; i >= 0; i--) {
      const s = strokes[i]
      if (s.text && strokeHit(s, x, y, 4 / propsRef.current.zoom)) return s
    }
    return null
  }, [])

  /** The box an editor draws at, in page units (position and size of the textarea). */
  const editorBox = useCallback((ed: TextEditor) => {
    const m = measureText(ed.value, ed.font, ed.size)
    const angle = ed.stroke ? textLayout(ed.stroke)?.angle ?? 0 : 0
    const lines = Math.max(1, m.lines.length)
    return {
      left: ed.x,
      top: ed.y - m.ascent,
      width: Math.max(m.width + 6, 24),
      height: lines * m.lineHeight + 4,
      angle,
    }
  }, [])

  // An editor belongs to the page and the box it was opened on: a page turn, an undo that
  // removed the box, or a redo that replaced it all close the editor rather than leave it
  // floating over different content.
  useEffect(() => {
    if (!editor) return
    const gone = editor.stroke && !props.page.strokes.some((s) => s.id === editor.stroke?.id)
    if (gone) closeEditor()
  }, [editor, props.page.strokes, closeEditor])

  useEffect(() => {
    closeEditor()
  }, [props.page.id, closeEditor])

  /* ---------------- pointer handlers ---------------- */

  /** Contact width that counts as a resting palm on this device (see PALM_CONTACT_PX). */
  const palmThreshold = useCallback(() => {
    if (PALM_CONTACT_PX <= 0) return Infinity
    return Math.min(PALM_MAX_PX, Math.max(PALM_CONTACT_PX, fingerWRef.current * 2))
  }, [])

  /** Geometry of the current touch contacts (the first two fingers). */
  const touchGeom = useCallback((): TouchGeom | null => {
    const entries = [...touchesRef.current.values()]
    if (entries.length < 2) return null
    const [a, b] = entries
    const dist = Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1)
    return { dist, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }
  }, [])

  /** Forget a half-collected sample: the next gesture starts from a clean slate. */
  const dropPendingTouchEval = useCallback(() => {
    touchMovedRef.current.clear()
    if (touchRafRef.current !== null) {
      cancelAnimationFrame(touchRafRef.current)
      touchRafRef.current = null
    }
  }, [])

  /** Record a fingertip landing. `finishTap` decides what the whole tap meant. */
  const trackTapDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (penDownRef.current) {
      // the stylus owns the page: knuckles tapping while it writes are not undo
      tapRef.current = null
      return
    }
    const now = performance.now()
    let tap = tapRef.current
    if (!tap || tap.moved || tap.maxCount >= 3 || now - tap.t0 > TAP_WINDOW_MS) {
      tap = { t0: now, maxCount: 0, moved: false, active: new Map() }
      tapRef.current = tap
    }
    tap.active.set(e.pointerId, { x: e.clientX, y: e.clientY })
    tap.maxCount = Math.max(tap.maxCount, tap.active.size)
  }, [])

  /**
   * A fingertip lifting: two fingertips that came down and went up quickly without travelling
   * undo, three redo. Every contact of the tap has to be quiet — a pinch or a swipe moves.
   */
  const finishTap = useCallback((pointerId: number, fire = true) => {
    const tap = tapRef.current
    if (!tap) return
    tap.active.delete(pointerId)
    if (tap.active.size > 0) return
    tapRef.current = null
    if (!fire) return
    const P = propsRef.current
    if (!P.gestures.tapUndo || tap.moved || penDownRef.current) return
    if (performance.now() - tap.t0 > TAP_WINDOW_MS) return
    if (tap.maxCount === 2) P.onUndo()
    else if (tap.maxCount === 3) P.onRedo()
  }, [])

  /** Ring under a hovering nib: the tip is invisible until it touches, small print is not. */
  const drawHoverRing = useCallback(
    (clientX: number, clientY: number) => {
      const P = propsRef.current
      const pt = toPage(clientX, clientY)
      const r =
        P.tool === 'eraser'
          ? P.eraserSize
          : P.tool === 'select'
            ? 0
            : Math.max(1.6, (P.tool === 'highlighter' ? P.highlighter.width : P.pen.width) / 2 + 0.6)
      const ctx = clearLive(r === 0 ? undefined : { x: pt.x - r - 2, y: pt.y - r - 2, w: (r + 2) * 2, h: (r + 2) * 2 })
      if (!ctx || r === 0) return
      ctx.beginPath()
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(31,111,235,0.5)'
      ctx.lineWidth = 1.1 / P.zoom
      ctx.stroke()
    },
    [toPage, clearLive],
  )

  const beginPinch = useCallback(
    (g: TouchGeom) => {
      pinchRef.current = { dist0: g.dist, cx0: g.cx, cy0: g.cy, lx: g.cx, ly: g.cy, prevScale: 1 }
      scaledRef.current = false
      swipeRef.current = 0
      scrollRef.current = null
      pendPinchRef.current = null
      modeRef.current = 'pinch'
      modePointerRef.current = null
      dropPendingTouchEval()
      propsRef.current.onPinchStart(g.cx, g.cy)
    },
    [dropPendingTouchEval],
  )

  /**
   * The stylus owns the page while it is down, but two fingertips moving apart (or together)
   * mean the user is zooming — or scrolling — on purpose. A pinch is armed when the second
   * contact lands and only takes over once the contacts have really moved, so a knuckle
   * resting on the screen still cannot abort the stroke in progress.
   */
  const maybeTakeOver = useCallback((geom?: TouchGeom | null) => {
    const pend = pendPinchRef.current
    if (!pend || modeRef.current !== 'draw' || !penDownRef.current) return
    if (touchesRef.current.size < 2) return
    const now = geom ?? touchGeom()
    if (!now) return
    const moved = Math.hypot(now.cx - pend.cx0, now.cy - pend.cy0)
    const scaled = Math.abs(now.dist / pend.dist0 - 1)
    if (scaled <= TAKEOVER_SCALE && moved <= TAKEOVER_MOVE_PX) return
    // the pen stroke is abandoned (never committed) and the fingers take the page
    drawPtsRef.current = []
    prevPtRef.current = null
    rulerLockRef.current = null
    clearLive()
    beginPinch(now)
    scaledRef.current = scaled > TAKEOVER_SCALE
  }, [beginPinch, touchGeom, clearLive])

  /**
   * Two-finger gestures are measured once per *round* of touch moves: a sample taken after
   * every moving fingertip has reported where it went.
   *
   * Touch moves arrive as one event per finger, so a sample taken per event pairs a fresh
   * fingertip with a stale one. During a plain two-finger swipe that stale pair looks like the
   * fingertips are closing in — enough to mistake a page-turn swipe for a pinch and lock the
   * whole gesture into zooming. Sampling per round keeps the measurement honest: a swipe is a
   * pure translation and a real pinch measures its true scale. A frame ends the wait anyway, so
   * a planted finger (which never moves) cannot stall the evaluation.
   */
  const evalTouchGesture = useCallback(() => {
    touchMovedRef.current.clear()
    const now = touchGeom()
    if (!now) return
    if (modeRef.current === 'draw' && penDownRef.current) {
      maybeTakeOver(now)
      return
    }
    if (modeRef.current !== 'pinch') return
    const P = propsRef.current
    const g = pinchRef.current
    if (!g || touchesRef.current.size < 2) return
    const scale = now.dist / g.dist0
    // One sample beyond the band can be a stray digitizer wobble, so the deviation has to
    // show up twice in a row, in the same direction, before the gesture is called a zoom.
    if (
      Math.abs(scale - 1) > PINCH_SCALE_BAND &&
      Math.abs(g.prevScale - 1) > PINCH_SCALE_BAND * 0.6 &&
      Math.sign(scale - 1) === Math.sign(g.prevScale - 1)
    ) {
      scaledRef.current = true
    }
    g.prevScale = scale
    if (scaledRef.current) {
      // zoom about the focal point captured at pinch start: the page stays still
      P.onPinchMove({ scale, cx: now.cx, cy: now.cy })
      g.lx = now.cx
      g.ly = now.cy
      return
    }
    // pure translation: pan the viewport, or scroll (which the host turns into page turns)
    const dx = now.cx - g.lx
    const dy = now.cy - g.ly
    if (swipeRef.current === 0) {
      const tx = now.cx - g.cx0
      const ty = now.cy - g.cy0
      if (Math.hypot(tx, ty) >= SWIPE_LOCK_PX) {
        swipeRef.current = Math.abs(ty) >= Math.abs(tx) * 1.6 ? 2 : 1
        // apply the travel so far, so nothing is lost while the intent was undecided
        if (swipeRef.current === 2) P.onScrollMove(tx, ty)
        else P.onPanMove(tx, ty)
        g.lx = now.cx
        g.ly = now.cy
        return
      }
      g.lx = now.cx
      g.ly = now.cy
      return
    }
    if (swipeRef.current === 2) P.onScrollMove(dx, dy)
    else P.onPanMove(dx, dy)
    g.lx = now.cx
    g.ly = now.cy
  }, [touchGeom, maybeTakeOver])

  /** A fingertip of a two-finger gesture moved: measure once its partner has reported too. */
  const scheduleTouchEval = useCallback(
    (pointerId: number) => {
      touchMovedRef.current.add(pointerId)
      const first = [...touchesRef.current.keys()].slice(0, 2)
      if (first.every((id) => touchMovedRef.current.has(id))) {
        evalTouchGesture()
        return
      }
      if (touchRafRef.current === null) {
        touchRafRef.current = requestAnimationFrame(() => {
          touchRafRef.current = null
          if (touchMovedRef.current.size > 0) evalTouchGesture()
        })
      }
    },
    [evalTouchGesture],
  )

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const P = propsRef.current
      // The editor owns its own clicks: a press inside the textarea must not start a marquee
      // or lay down ink behind it.
      if (e.target instanceof Element && e.target.closest('.text-editor')) return
      if (editorRef.current) commitEditor()
      // The Text tool hands the page to the browser: capturing the pointer or swallowing the
      // event would break the text selection it exists for. Touch still goes through the app
      // below, so panning and pinching keep working while reading. A mouse or pen press is
      // remembered instead, so a tap that goes nowhere can open — or start — a text box.
      if (P.tool === 'text' && e.pointerType !== 'touch') {
        textTapRef.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
        return
      }
      // A stylus drag across the PDF's printed text is a selection, and Chrome never delivers
      // its pointerup — the tap armed above can outlive its own stroke. The pen's pointer id is
      // reused, so the next press must start from a clean slate: without this the *next* stroke
      // would be read as that old tap on the way up and never commit its ink.
      textTapRef.current = null
      const el = e.currentTarget
      el.setPointerCapture(e.pointerId)
      flickRef.current = null

      const pt = toPage(e.clientX, e.clientY)

      // pinch tracking for touch pointers
      if (e.pointerType === 'touch') {
        // A broad contact is a resting palm: it must never draw, pinch, or interrupt the pen.
        const w = Math.max(e.width, e.height)
        if (w >= palmThreshold()) return
        if (w >= 2) fingerWRef.current = fingerWRef.current ? Math.min(fingerWRef.current, w) : w
        touchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
        trackTapDown(e)
        if (touchesRef.current.size >= 2) {
          if (modeRef.current === 'pinch') return // a third finger neither starts nor restarts a pinch
          const g = touchGeom()
          if (!g) return
          if (modeRef.current === 'draw' && penDownRef.current) {
            // The stylus is writing. Two fingers are down but nothing has moved yet, so this
            // could be a knuckle rest as easily as a deliberate pinch: arm it, and let the
            // contacts prove themselves by moving (see maybeTakeOver).
            dropPendingTouchEval()
            pendPinchRef.current = { dist0: g.dist, cx0: g.cx, cy0: g.cy }
            return
          }
          // begin pinch; abort any in-progress finger stroke from touch
          if (modeRef.current === 'draw') {
            drawPtsRef.current = []
            prevPtRef.current = null
            clearLive()
          }
          beginPinch(g)
          return
        }
        if (modeRef.current === 'pinch') return
        // The stylus owns the page while it is down: a single fingertip or knuckle only gets
        // tracked (a second narrow contact arms a pinch above), it never draws or scrolls.
        if (penDownRef.current) return
        if (!P.fingerDraws) {
          // pen-only mode: a finger scrolls the viewport (and turns pages when the page fits)
          modeRef.current = 'scroll'
          modePointerRef.current = e.pointerId
          scrollRef.current = { x: e.clientX, y: e.clientY }
          return
        }
      }
      if (e.pointerType === 'pen') {
        penDownRef.current = true
        penPointerRef.current = e.pointerId
        tapRef.current = null // a nib landing is never part of a fingertip tap
        // the pen tip brushing the screen mid-pinch must not kill the pinch or leave ink
        if (modeRef.current === 'pinch') return
      }
      if (modeRef.current === 'scroll') {
        scrollRef.current = null
        P.onScrollEnd()
      }
      modePointerRef.current = e.pointerId

      // The stylus side button erases for as long as it is held — an S Pen barrel button,
      // the spec'd button 5, or (on some devices) a flipped eraser tip.
      const penEraser = penButtonHeld(e)

      // pan: space bar, middle mouse (the mouse's, not a pen's side button)
      if (P.spaceDown || (e.button === 1 && !penEraser)) {
        modeRef.current = 'pan'
        panRef.current = { x0: e.clientX, y0: e.clientY }
        return
      }
      if (e.button !== 0 && e.pointerType === 'pen' && !penEraser) return

      const tool: Tool = penEraser ? 'eraser' : P.tool
      if (tool === 'eraser') {
        modeRef.current = 'erase'
        eraseHitsRef.current = []
        if (P.eraserMode === 'partial') {
          // a swipe of the pixel eraser: a stroke at a time from here, cut where it crosses
          partialRef.current = {
            pageId: P.page.id,
            radius: P.eraserSize,
            current: P.page.strokes,
            before: new Map(),
            lineage: new Map(),
          }
          trimPartialErase([pt])
        } else {
          partialRef.current = null
          eraseAt(pt.x, pt.y, P.eraserSize)
        }
        return
      }
      if (tool === 'select') {
        // a double-click opens a text box for editing (a single one just selects it): the
        // pointer event carries no click count in Chrome, so the box is opened from the
        // dblclick handler instead (see handleDoubleClick)
        // the grips sit on top of the ink, so they get first refusal on the press
        const sel = P.page.strokes.filter((s) => P.selection.includes(s.id))
        const box = sel.length ? selBox(sel, P.zoom) : null
        const grip = box ? handleAt(pt, box, P.zoom) : null
        if (box && grip) {
          const anchor = anchorFor(grip, box)
          const start: Point =
            grip === 'rot'
              ? pt
              : {
                  x: grip === 'nw' || grip === 'sw' ? box.minX : box.maxX,
                  y: grip === 'nw' || grip === 'ne' ? box.minY : box.maxY,
                  w: 1,
                }
          modeRef.current = 'transform'
          transformRef.current = { handle: grip, box, anchor, start, angle0: Math.atan2(pt.y - anchor.y, pt.x - anchor.x), strokes: sel }
          transformOutRef.current = null
          paintInkFull({ excludeIds: new Set(P.selection) })
          return
        }
        const hit = topStrokeAt(P.page.strokes, pt.x, pt.y, 8 / P.zoom)
        if (hit) {
          let nextSel = P.selection
          if (!P.selection.includes(hit.id)) {
            nextSel = e.shiftKey ? [...P.selection, hit.id] : [hit.id]
            P.onSelectionChange(nextSel)
          }
          modeRef.current = 'move'
          moveRef.current = { x0: pt.x, y0: pt.y, dx: 0, dy: 0, ids: new Set(nextSel) }
          paintInkFull({ excludeIds: new Set(nextSel) })
        } else {
          if (!e.shiftKey && P.selection.length) P.onSelectionChange([])
          modeRef.current = 'marquee'
          // the lasso is the path the hand traces, not a box: anything the loop passes over
          // can be picked up, in whatever shape the reader drew it
          marqueeRef.current = [{ x: pt.x, y: pt.y, w: 1 }]
        }
        return
      }

      if (tool === 'text') {
        // A finger on the Text tool reads the page: pinch and scroll above have had their say,
        // and a fingertip that is not part of a gesture scrolls rather than drawing.
        modeRef.current = 'scroll'
        modePointerRef.current = e.pointerId
        scrollRef.current = { x: e.clientX, y: e.clientY }
        return
      }

      if (tool === 'laser') {
        // The laser pointer: light that fades on its own once the pointer lifts. Nothing is
        // committed — the trail is never part of the page's strokes — and a press anywhere
        // starts a fresh trail (and stops the old one's fade).
        modeRef.current = 'laser'
        modePointerRef.current = e.pointerId
        laserLiftedRef.current = null
        laserPtsRef.current = [{ x: pt.x, y: pt.y, t: performance.now() }]
        paintLaserRef.current()
        return
      }

      // A fingertip about to draw is watched in case the stroke turns out to be a page flick:
      // both branches below lay down ink, and both are cancelled if it is (see flickedPage).
      flickRef.current =
        e.pointerType === 'touch'
          ? { id: e.pointerId, t: e.timeStamp, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, path: 0 }
          : null

      if (tool === 'shape') {
        // a drag from corner to corner; the preview is drawn until the pointer lifts
        modeRef.current = 'draw'
        drawToolRef.current = 'shape'
        drawShapeRef.current = P.shape.kind
        drawSettingsRef.current = { color: P.shape.color, width: P.shape.width, type: 'ballpoint' }
        const start: Point = { x: pt.x, y: pt.y, w: 1 }
        drawPtsRef.current = [start, { ...start }]
        prevPtRef.current = pt
        dragModsRef.current = { constrain: e.shiftKey, fromCentre: e.altKey }
        clearLive()
        return
      }

      // pen / highlighter
      modeRef.current = 'draw'
      const settings = tool === 'highlighter' ? P.highlighter : P.pen
      // A stroke that begins on the ruler's edge is locked to it and stays straight, however
      // the hand wanders: every later sample is pulled back onto the same line.
      const lock = rulerLockAt(P.ruler, pt.x, pt.y)
      rulerLockRef.current = lock
      const first = lock ? projectOnLock(lock, pt.x, pt.y) : pt
      const init: Point = { x: first.x, y: first.y, w: 1 }
      drawPtsRef.current = [init]
      prevPtRef.current = { x: first.x, y: first.y }
      speedHistRef.current = [{ t: e.timeStamp, x: e.clientX, y: e.clientY }]
      speedRef.current = 0
      heldRef.current = false
      drawToolRef.current = tool
      drawSettingsRef.current = settings

      // Initialize CurvedBuilder for pen tool (Catmull-Rom splines)
      if (tool === 'pen') {
        curvedBuilderRef.current = new CurvedBuilder()
        const element = {
          x: first.x,
          y: first.y,
          pressure: 0.5, // initial pressure, will be updated on move
          timestamp: e.timeStamp,
        }
        curvedBuilderRef.current.handleEvent({ type: 'down', element }, e.timeStamp)
      } else {
        curvedBuilderRef.current = null
      }

      // First ink now, not on the next animation frame. Waiting for a frame is the one piece
      // of latency a writer can see: the gap between the nib touching the page and the dot
      // appearing under it. Every later sample repaints on the frame it belongs to.
      paintLive()
      armHoldTimer()
    },
    [toPage, eraseAt, trimPartialErase, paintInkFull, clearLive, palmThreshold, beginPinch, touchGeom, dropPendingTouchEval, trackTapDown, selBox, handleAt, anchorFor, commitEditor],
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const P = propsRef.current
      if (e.target instanceof Element && e.target.closest('.text-editor')) return

      if (e.pointerType === 'touch' && touchesRef.current.has(e.pointerId)) {
        touchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      }
      if (e.pointerType === 'touch') {
        const tap = tapRef.current
        const start = tap?.active.get(e.pointerId)
        // travel beyond a jitter means this was a pinch/scroll, not a tap
        if (tap && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_MOVE_PX) tap.moved = true
      }
      // The stylus itself can drive a takeover while the fingertips are still; when they are
      // moving, their own round of samples decides instead (see evalTouchGesture).
      if (e.pointerType !== 'touch' && touchMovedRef.current.size === 0) maybeTakeOver()

      // A hovering stylus: show where the nib will land, and let its side button swap the
      // eraser in without a trip to the toolbar. Hover reports pressure 0 and never draws.
      if (e.pointerType === 'pen' && e.pressure === 0 && !penDownRef.current) {
        const held = penButtonHeld(e)
        if (held && !penBtnRef.current) propsRef.current.onPenButtonPress()
        penBtnRef.current = held
        // while something else is running (a finger stroke, a pinch) the ring would only
        // scribble over its live feedback, so the hover waits for an idle page
        if (!modeRef.current) {
          drawHoverRing(e.clientX, e.clientY)
          return
        }
      } else if (e.pointerType === 'pen') {
        penBtnRef.current = false
      }

      const mode = modeRef.current
      if (!mode) return

      if (mode === 'pinch') {
        // the pen keeps sending moves while the fingers gesture: only touch drives the viewport
        if (e.pointerType !== 'touch' || !touchesRef.current.has(e.pointerId)) return
        scheduleTouchEval(e.pointerId)
        return
      }

      // two fingertips while the stylus writes: armed, and measured the same way
      if (e.pointerType === 'touch' && touchesRef.current.size >= 2) {
        scheduleTouchEval(e.pointerId)
        return
      }

      // Only the pointer that started the gesture drives it. A palm heel sliding across the
      // page while the stylus writes used to feed its coordinates into the pen's stroke.
      if (e.pointerId !== modePointerRef.current) return

      if (mode === 'scroll') {
        const s = scrollRef.current
        if (s) {
          P.onScrollMove(e.clientX - s.x, e.clientY - s.y)
          s.x = e.clientX
          s.y = e.clientY
        }
        return
      }
      if (mode === 'pan') {
        const p = panRef.current
        if (!p) return
        P.onPanMove(e.clientX - p.x0, e.clientY - p.y0)
        p.x0 = e.clientX
        p.y0 = e.clientY
        return
      }

      const pt = toPage(e.clientX, e.clientY)

      if (mode === 'erase') {
        const prev = prevPtRef.current ?? pt
        const steps = Math.max(1, Math.ceil(Math.hypot(pt.x - prev.x, pt.y - prev.y) / (P.eraserSize / 2)))
        if (P.eraserMode === 'partial') {
          // the same walk of the eraser, but as one path: the strokes it crosses are cut where
          // the swipe passed and the pieces are shown in their place
          const walk: Point[] = []
          for (let i = 1; i <= steps; i++) {
            const t = i / steps
            // `w` is the ink width factor and means nothing to the eraser: the swipe only has a
            // path and a radius
            walk.push({ x: prev.x + (pt.x - prev.x) * t, y: prev.y + (pt.y - prev.y) * t, w: 1 })
          }
          trimPartialErase(walk)
        } else {
          for (let i = 1; i <= steps; i++) {
            const t = i / steps
            eraseAt(prev.x + (pt.x - prev.x) * t, prev.y + (pt.y - prev.y) * t, P.eraserSize)
          }
        }
        prevPtRef.current = pt
        const er = P.eraserSize
        const ctx = clearLive({ x: pt.x - er - 2, y: pt.y - er - 2, w: (er + 2) * 2, h: (er + 2) * 2 })
        if (ctx) {
          ctx.beginPath()
          ctx.arc(pt.x, pt.y, P.eraserSize, 0, Math.PI * 2)
          ctx.strokeStyle = 'rgba(31,111,235,0.55)'
          ctx.lineWidth = 1.2 / P.zoom
          ctx.stroke()
        }
        return
      }

      if (mode === 'transform') {
        const tr = transformRef.current
        if (!tr) return
        const after = transformFrom(tr, pt)
        transformOutRef.current = after
        const box = selBox(after, P.zoom)
        const ctx = clearLive(box ? selBoundsRect(box, P.zoom) : undefined)
        if (ctx) {
          // the preview is drawn from the small copies: a photo the reader is resizing should
          // follow the grip, not the size of the file behind it
          drawStrokes(ctx, after, { lowRes: true })
          if (box) drawSelChrome(ctx, box, P.zoom)
        }
        return
      }

      if (mode === 'marquee') {
        const m = marqueeRef.current
        if (!m) return
        const last = m[m.length - 1]
        // one point every few pixels: the lasso is a shape, not a cloud of samples
        if (Math.hypot(pt.x - last.x, pt.y - last.y) < 3 / P.zoom) return
        m.push({ x: pt.x, y: pt.y, w: 1 })
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (const q of m) {
          if (q.x < minX) minX = q.x
          if (q.y < minY) minY = q.y
          if (q.x > maxX) maxX = q.x
          if (q.y > maxY) maxY = q.y
        }
        const ctx = clearLive({ x: minX - 2, y: minY - 2, w: maxX - minX + 4, h: maxY - minY + 4 })
        if (ctx) {
          ctx.beginPath()
          ctx.moveTo(m[0].x, m[0].y)
          for (const q of m) ctx.lineTo(q.x, q.y)
          ctx.closePath()
          ctx.fillStyle = 'rgba(31,111,235,0.10)'
          ctx.fill()
          ctx.strokeStyle = ACCENT
          ctx.lineWidth = 1.2 / P.zoom
          ctx.setLineDash([6 / P.zoom, 4 / P.zoom])
          ctx.stroke()
          ctx.setLineDash([])
        }
        return
      }

      if (mode === 'laser') {
        // Sample the trail. Coalesced events carry the samples the browser batched into this
        // frame, so a quick sweep keeps its shape instead of becoming a few long chords, and a
        // short distance gate keeps a slow hand from stacking points on one spot.
        const native = e.nativeEvent
        const events: PointerEvent[] =
          typeof native.getCoalescedEvents === 'function' && native.getCoalescedEvents().length
            ? native.getCoalescedEvents()
            : [native]
        const pts = laserPtsRef.current
        for (const ev of events) {
          const p = toPage(ev.clientX, ev.clientY)
          const prev = pts[pts.length - 1]
          if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 1.2) continue
          pts.push({ x: p.x, y: p.y, t: performance.now() })
        }
        if (pts.length > LASER_MAX_POINTS) pts.splice(0, pts.length - LASER_MAX_POINTS)
        scheduleLaser()
        return
      }

      if (mode === 'move') {
        const m = moveRef.current
        if (!m) return
        m.dx = pt.x - m.x0
        m.dy = pt.y - m.y0
        // the ink that is being dragged, where it now is
        const moving = P.page.strokes.filter((s) => m.ids.has(s.id))
        const bb = strokesBounds(moving)
        const moved = bb
          ? { x: bb.minX + m.dx - 4, y: bb.minY + m.dy - 4, w: bb.maxX - bb.minX + 8, h: bb.maxY - bb.minY + 8 }
          : undefined
        const ctx = clearLive(moved)
        if (ctx) {
          ctx.save()
          ctx.translate(m.dx, m.dy)
          for (const s of P.page.strokes) {
            // a picture is drawn from its small copy while it moves: the sharp one is waiting
            // for the moment the drag ends
            if (m.ids.has(s.id)) drawStroke(ctx, s, undefined, { lowRes: true })
          }
          ctx.restore()
        }
        return
      }

      if (mode === 'draw') {
        // A fingertip stroke that ends up travelling far, fast, straight and vertical was never
        // a stroke: it is the reader sliding to the next page (see FINGER_FLICK_PX). The ink
        // it had begun is dropped and the slide is handed to the scroller, so the page pans —
        // and turns at the edge, or straight away when it already fits — exactly as it does
        // when a finger scrolls with pen-only drawing.
        const flick = flickRef.current
        if (flick && flick.id === e.pointerId) {
          flick.path += Math.hypot(e.clientX - flick.lastX, e.clientY - flick.lastY)
          flick.lastX = e.clientX
          flick.lastY = e.clientY
          if (flickedPage(flick, e)) {
            flickRef.current = null
            clearHoldTimer()
            drawPtsRef.current = []
            prevPtRef.current = null
            rulerLockRef.current = null
            clearLive()
            modeRef.current = 'scroll'
            scrollRef.current = { x: e.clientX, y: e.clientY }
            P.onScrollMove(e.clientX - flick.x, e.clientY - flick.y)
            return
          }
          if (e.timeStamp - flick.t > FINGER_FLICK_MS) flickRef.current = null // a stroke after all
        }
        if (drawToolRef.current === 'shape') {
          const start = drawPtsRef.current[0]
          const p = toPage(e.clientX, e.clientY)
          if (start) drawPtsRef.current = [start, { x: p.x, y: p.y, w: 1 }]
          dragModsRef.current = { constrain: e.shiftKey, fromCentre: e.altKey }
          scheduleLive()
          return
        }
        const native = e.nativeEvent
        const events: PointerEvent[] =
          typeof native.getCoalescedEvents === 'function' && native.getCoalescedEvents().length
            ? native.getCoalescedEvents()
            : [native]
        const lock = rulerLockRef.current
        for (const ev of events) {
          const at = toPage(ev.clientX, ev.clientY)
          const p = lock ? projectOnLock(lock, at.x, at.y) : at
          const prev = prevPtRef.current ?? p
          const dist = Math.hypot(p.x - prev.x, p.y - prev.y)
          if (dist < 0.4) continue
          const npt: Point = { x: p.x, y: p.y, w: widthFactor(ev) }
          drawPtsRef.current.push(npt)
          prevPtRef.current = p
          if (dist > 4) heldRef.current = false
          armHoldTimer()

          // Feed event to CurvedBuilder for pen tool
          if (drawToolRef.current === 'pen' && curvedBuilderRef.current) {
            const element = {
              x: p.x,
              y: p.y,
              pressure: Math.min(1, Math.max(0, npt.w)), // clamp pressure to 0-1
              timestamp: ev.timeStamp,
            }
            curvedBuilderRef.current.handleEvent({ type: 'move', element }, ev.timeStamp)
          }
        }
        scheduleLive()
        return
      }
    },
    [toPage, clearLive, scheduleLive, eraseAt, trimPartialErase, maybeTakeOver, scheduleTouchEval, drawHoverRing, transformFrom, selBox, selBoundsRect, drawSelChrome],
  )

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const P = propsRef.current
      const mode = modeRef.current
      if (e.target instanceof Element && e.target.closest('.text-editor')) return
      clearHoldTimer()
      if (e.pointerType === 'touch') {
        touchesRef.current.delete(e.pointerId)
        finishTap(e.pointerId)
      }
      // A tap with the Text tool (mouse or stylus): open the box under the point, or start a
      // new one where it was tapped. A drag instead selects the document's own printed text.
      const textTap = textTapRef.current
      if (textTap && textTap.id === e.pointerId) {
        textTapRef.current = null
        if (Math.hypot(e.clientX - textTap.x, e.clientY - textTap.y) <= 6) {
          const pt = toPage(e.clientX, e.clientY)
          const existing = textAt(pt.x, pt.y)
          if (existing?.text) {
            const l = textLayout(existing)
            openEditor({
              stroke: existing,
              x: l?.origin.x ?? pt.x,
              y: l?.origin.y ?? pt.y,
              font: existing.text.font,
              size: existing.width,
              color: existing.color,
              value: existing.text.content,
            })
          } else {
            openEditor({
              stroke: null,
              x: pt.x,
              y: pt.y,
              font: P.text.font,
              size: P.text.size,
              color: P.text.color,
              value: '',
            })
          }
        }
        return
      }
      // only the pen contact that owns the page may release it: a palm can be delivered as a pen
      // and cancelled a moment later (see penPointerRef), and that cancel must not hand the page
      // to whatever fingertip lands next while the real nib is still writing
      if (e.pointerType === 'pen' && penPointerRef.current === e.pointerId) {
        penPointerRef.current = null
        penDownRef.current = false
      }
      if (touchesRef.current.size < 2) pendPinchRef.current = null

      if (mode === 'pinch') {
        if (touchesRef.current.size < 2) {
          modeRef.current = null
          pinchRef.current = null
          scaledRef.current = false
          swipeRef.current = 0
          dropPendingTouchEval()
          P.onScrollEnd()
          P.onPinchEnd()
        }
        return
      }
      // A palm heel or knuckle lifting must not end the stylus stroke early (which used to
      // commit a truncated stroke and drop everything drawn after it).
      if (e.pointerId !== modePointerRef.current) return
      modePointerRef.current = null

      if (mode === 'pan') {
        modeRef.current = null
        panRef.current = null
        return
      }
      if (mode === 'scroll') {
        modeRef.current = null
        scrollRef.current = null
        P.onScrollEnd()
        return
      }
      if (mode === 'laser') {
        // Lifting does not end the trail: it keeps glowing, and this is the moment its fade
        // clock starts. While the pointer was down nothing faded at all.
        laserLiftedRef.current = performance.now()
        paintLaserRef.current()
        modeRef.current = null
        return
      }
      if (mode === 'draw') {
        const pts = drawPtsRef.current
        const tool = drawToolRef.current
        drawPtsRef.current = []
        prevPtRef.current = null
        rulerLockRef.current = null
        modeRef.current = null
        clearLive()

        // Finalize CurvedBuilder for pen tool
        let penPath: PenPath | null = null
        if (tool === 'pen' && curvedBuilderRef.current) {
          const finalElement = pts.length > 0 ? {
            x: pts[pts.length - 1].x,
            y: pts[pts.length - 1].y,
            pressure: Math.min(1, Math.max(0, pts[pts.length - 1].w)),
            timestamp: performance.now(),
          } : null
          if (finalElement) {
            curvedBuilderRef.current.handleEvent({ type: 'up', element: finalElement }, performance.now())
          }
          penPath = curvedBuilderRef.current.toPath()
          curvedBuilderRef.current = null
        }
        if (tool === 'shape') {
          const [a, b] = pts
          if (a && b && Math.hypot(b.x - a.x, b.y - a.y) >= SHAPE_MIN_DRAG) {
            const laid = shapeStrokes(drawShapeRef.current, a, b, drawSettingsRef.current, dragModsRef.current)
            if (laid.length) {
              P.onCommit([...P.page.strokes, ...laid], { kind: 'addStrokes', pageId: P.page.id, strokes: laid })
            }
          }
          // a drag too short to be a shape leaves the page as it was: the preview lived on the
          // live layer, so there is nothing to repaint here — and a stray tap must not turn
          // into a full re-raster of an ink-heavy page
          return
        }
        if (pts.length === 0) return
        const stroke: Stroke = {
          id: uid('s_'),
          tool,
          color: drawSettingsRef.current.color,
          width: drawSettingsRef.current.width,
          pen: tool === 'pen' ? drawSettingsRef.current.type : undefined,
          // Use PenPath points if available (from CurvedBuilder), otherwise use raw points
          points: penPath ? pointsFromPenPath(penPath) : pts,
          // Mark strokes from PenPath as already smooth to avoid double-smoothing
          fromPenPath: !!penPath,
        }
        // Gesture recognition (pen only)
        if (tool === 'pen') {
          const g = P.gestures
          if (g.straighten && heldRef.current) {
            const shape = classifyHeldShape(stroke, isClosedShape(pts))
            if (shape === 'line') {
              const cleaned = straightLineStroke(stroke)
              P.onCommit([...P.page.strokes, cleaned], { kind: 'addStroke', pageId: P.page.id, stroke: cleaned })
              P.onGestureFeedback('Line straightened')
              return
            }
            if (shape) {
              const cleaned = snappedShapeStroke(stroke, shape)
              if (cleaned) {
                P.onCommit([...P.page.strokes, cleaned], { kind: 'addStroke', pageId: P.page.id, stroke: cleaned })
                P.onGestureFeedback(HELD_SHAPE_LABEL[shape])
                return
              }
            }
          }
          if (g.scribble && isScribble(pts)) {
            const hits: Stroke[] = []
            for (const s of P.page.strokes) {
              for (const p of pts) {
                if (strokeHit(s, p.x, p.y, 6)) {
                  hits.push(s)
                  break
                }
              }
            }
            if (hits.length) {
              commitRemove(hits)
              P.onGestureFeedback(`Scribble → erased ${hits.length} stroke${hits.length > 1 ? 's' : ''}`)
              return
            }
            // Nothing under the scratch: keep the stroke as ink rather than silently dropping
            // what the user wrote (a scratch on blank paper is harmless, lost writing is not).
          }
          if (g.circleLasso && isLassoLoop(pts)) {
            // Only a loop that really contains whole strokes selects them: a cursive loop that
            // happens to close over a line of writing must stay ink, not vanish into a selection.
            const inside = strokesInsideLoop(P.page.strokes, pts)
            if (inside.length) {
              P.onSelectionChange(inside.map((s) => s.id))
              P.onGestureFeedback(`Circled → selected ${inside.length} stroke${inside.length > 1 ? 's' : ''}`)
              return
            }
          }
        }
        P.onCommit([...P.page.strokes, stroke], { kind: 'addStroke', pageId: P.page.id, stroke })
        return
      }
      if (mode === 'erase') {
        modeRef.current = null
        const hits = eraseHitsRef.current
        eraseHitsRef.current = []
        prevPtRef.current = null
        clearLive()
        commitRemove(hits)
        commitPartialErase()
        return
      }
      if (mode === 'marquee') {
        modeRef.current = null
        clearLive()
        const m = marqueeRef.current
        marqueeRef.current = null
        if (!m || m.length < 3) return
        // whatever the loop passed over is taken: the lasso is freehand, so it can pick up a
        // word, a picture, or a scatter of strokes in whatever shape it was drawn
        const hits = strokesInLasso(P.page.strokes, m)
        if (hits.length) P.onSelectionChange(hits.map((s) => s.id))
        return
      }
      if (mode === 'transform') {
        modeRef.current = null
        transformRef.current = null
        const after = transformOutRef.current
        transformOutRef.current = null
        clearLive()
        if (after) {
          const ids = new Set(after.map((s) => s.id))
          const before = P.page.strokes.filter((s) => ids.has(s.id))
          P.onTransformStrokes(before, after)
        } else {
          paintInkFull()
        }
        return
      }
      if (mode === 'move') {
        modeRef.current = null
        const m = moveRef.current
        moveRef.current = null
        clearLive()
        if (!m) return
        if (Math.abs(m.dx) > 0.5 || Math.abs(m.dy) > 0.5) {
          const ids = [...m.ids]
          const next = P.page.strokes.map((s) =>
            m.ids.has(s.id)
              ? { ...s, points: s.points.map((p) => ({ ...p, x: p.x + m.dx, y: p.y + m.dy })) }
              : s,
          )
          P.onCommit(next, { kind: 'moveStrokes', pageId: P.page.id, ids, dx: m.dx, dy: m.dy })
        } else {
          paintInkFull()
        }
        return
      }
    },
    [clearLive, commitRemove, commitPartialErase, paintInkFull, dropPendingTouchEval, finishTap],
  )

  /**
   * Double-clicking a text box opens it for editing. This rides the browser's own double-click
   * detection rather than counting pointer presses: Chrome reports `detail: 0` on pointer
   * events, so a press cannot tell a double-click from a single one.
   */
  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const P = propsRef.current
      if (P.tool !== 'select' && P.tool !== 'text') return
      if (e.target instanceof Element && e.target.closest('.text-editor')) return
      const pt = toPage(e.clientX, e.clientY)
      const hit = textAt(pt.x, pt.y)
      if (!hit?.text) return
      const l = textLayout(hit)
      openEditor({
        stroke: hit,
        x: l?.origin.x ?? pt.x,
        y: l?.origin.y ?? pt.y,
        font: hit.text.font,
        size: hit.width,
        color: hit.color,
        value: hit.text.content,
      })
    },
    [toPage, textAt, openEditor],
  )

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const P = propsRef.current
      const mode = modeRef.current
      if (e.target instanceof Element && e.target.closest('.text-editor')) return
      clearHoldTimer()
      // A cancelled press is not a tap: it must never open an editor later.
      if (textTapRef.current?.id === e.pointerId) textTapRef.current = null
      if (e.pointerType === 'touch') {
        touchesRef.current.delete(e.pointerId)
        finishTap(e.pointerId, false)
      }
      // as on pointerup: only the pen that owns the page releases it, so a reclassified palm
      // cannot unlock the page mid-stroke
      if (e.pointerType === 'pen' && penPointerRef.current === e.pointerId) {
        penPointerRef.current = null
        penDownRef.current = false
      }
      if (touchesRef.current.size < 2) pendPinchRef.current = null
      if (mode === 'pinch') {
        modeRef.current = null
        modePointerRef.current = null
        pinchRef.current = null
        scaledRef.current = false
        swipeRef.current = 0
        touchesRef.current.clear()
        dropPendingTouchEval()
        P.onScrollEnd()
        P.onPinchEnd()
        return
      }
      // A cancelled palm contact must not tear down the stylus stroke it was not driving.
      if (e.pointerId !== modePointerRef.current) return
      modePointerRef.current = null
      modeRef.current = null
      if (mode === 'scroll') {
        scrollRef.current = null
        P.onScrollEnd()
      } else if (mode === 'draw') {
        drawPtsRef.current = []
        prevPtRef.current = null
        rulerLockRef.current = null
        // Clean up CurvedBuilder
        curvedBuilderRef.current = null
        clearLive()
        paintInkFull()
      } else if (mode === 'erase') {
        eraseHitsRef.current = []
        prevPtRef.current = null
        partialRef.current = null
        clearLive()
        paintInkFull()
      } else if (mode === 'marquee' || mode === 'move' || mode === 'transform') {
        marqueeRef.current = null
        moveRef.current = null
        transformRef.current = null
        transformOutRef.current = null
        clearLive()
        paintInkFull()
      } else if (mode === 'pan') {
        panRef.current = null
      }
    },
    [clearLive, paintInkFull, dropPendingTouchEval, finishTap],
  )

  /**
   * Rasterise the neighbouring PDF pages while the reader is still on this one, so turning
   * the page shows a finished raster instead of waiting for pdf.js. `prefetchPdf` is a
   * comma-separated list of page indices, already skipping pages this notebook does not hold.
   */
  useEffect(() => {
    const pdf = props.pdf
    const wanted = (props.prefetchPdf || '')
      .split(',')
      .map((s) => Number(s))
      .filter((v) => Number.isFinite(v))
    if (!pdf || wanted.length === 0) return
    let alive = true
    const run = () => {
      if (!alive) return
      for (const i of wanted) {
        void rasterizePage(pdf, i, props.pageW, props.pageH, props.renderScale, 'page', props.page.pdfRotate ?? 0)
      }
    }
    const handle = window.requestIdleCallback
      ? window.requestIdleCallback(run, { timeout: 1500 })
      : window.setTimeout(run, 400)
    return () => {
      alive = false
      window.cancelIdleCallback?.(handle)
      window.clearTimeout(handle)
    }
  }, [props.pdf, props.prefetchPdf, props.page.pdfRotate, props.pageW, props.pageH, props.renderScale])

  /**
   * The Text tool's layer. It is filled only while the tool is active: with any other tool the
   * page must not contain selectable text at all, or a pen drag across it would start a text
   * selection instead of laying down ink.
   */
  useEffect(() => {
    const el = textRef.current
    if (!el) return
    const pdf = props.pdf
    const idx = props.page.pdfPageIndex
    if (props.tool !== 'text' || !pdf || idx === undefined) {
      if (el.childElementCount) el.replaceChildren()
      return
    }

    let live = true
    const paint = (spans: TextSpan[]) => {
      const layer = textRef.current
      if (!live || !layer) return
      const frag = document.createDocumentFragment()
      for (const s of spans) {
        const span = document.createElement('span')
        span.textContent = s.text
        span.style.left = `${s.left}px`
        span.style.top = `${s.top}px`
        span.style.fontSize = `${s.fontSize}px`
        frag.appendChild(span)
      }
      layer.replaceChildren(frag)
      // second pass: the spans are laid out in the page's font, so stretch each one to the
      // width the document measured for that run of text
      const nodes = layer.children
      for (let i = 0; i < nodes.length && i < spans.length; i++) {
        const node = nodes[i] as HTMLElement
        const w = spans[i].width
        if (w > 0 && node.offsetWidth > 0) node.style.transform = `scaleX(${w / node.offsetWidth})`
      }
    }

    const turn = props.page.pdfRotate ?? 0
    const key = `${idx}@${Math.round(props.pageW)}@${turn}`
    const cached = textCacheRef.current.get(key)
    if (cached) {
      paint(cached)
      return
    }
    void (async () => {
      const spans = await pageTextSpans(pdf, idx, props.pageW, turn).catch(() => [])
      textCacheRef.current.set(key, spans)
      paint(spans)
    })()
    return () => {
      live = false
    }
  }, [props.tool, props.pdf, props.page.pdfPageIndex, props.page.pdfRotate, props.pageW])

  const cursor =
    props.spaceDown || modeRef.current === 'pan'
      ? 'grab'
      : props.tool === 'eraser'
        ? 'cell'
        : props.tool === 'select'
          ? 'default'
          : props.tool === 'text'
            ? 'text'
            : 'crosshair'

  const box = editor ? editorBox(editor) : null

  // Every layer covers the same geometry: the whole page at `renderScale`, or — when the screen
  // outruns that raster — the block of the page the reader is looking at, at the display's own
  // resolution (see LayerGeom). The wrapper keeps the page's size either way, so hit-testing,
  // pinch geometry and the text layer are all unaffected.
  const layerStyle = { left: geom.x, top: geom.y, width: geom.w, height: geom.h }

  return (
    <div
      ref={wrapperRef}
      className={'page-view' + (props.tool === 'text' ? ' text-active' : '')}
      style={{ width: cssW, height: cssH, cursor, '--zoom': props.zoom } as React.CSSProperties}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onDoubleClick={handleDoubleClick}
      onPointerLeave={() => {
        penBtnRef.current = false
        if (!modeRef.current) clearLive()
      }}
    >
      <canvas data-layer="bg" ref={bgRef} width={devW} height={devH} style={layerStyle} />
      <div className="pdf-text-layer" ref={textRef} />
      <canvas data-layer="ink" ref={inkRef} width={devW} height={devH} style={layerStyle} />
      {props.ruler.kind !== 'off' && props.tool !== 'laser' && (
        <RulerOverlay ruler={props.ruler} toPage={toPage} onRuler={props.onRuler} />
      )}
      {editor && box && (
        <textarea
          className="text-editor"
          autoFocus
          value={editor.value}
          spellCheck={false}
          placeholder="Type…"
          aria-label="Text box"
          style={{
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
            fontFamily: FONT_STACKS[editor.font],
            fontSize: editor.size,
            lineHeight: TEXT_LINE_HEIGHT,
            color: editor.color,
            transform: box.angle ? `rotate(${box.angle}rad)` : undefined,
            transformOrigin: '0 0',
          }}
          onChange={(e) => {
            const value = e.target.value
            setEditor((ed) => (ed ? { ...ed, value } : ed))
          }}
          onBlur={commitEditor}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              closeEditor()
              return
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              commitEditor()
            }
          }}
        />
      )}
      <canvas
        data-layer="live"
        ref={liveRef}
        width={devW}
        height={devH}
        style={{ ...layerStyle, cursor }}
      />
      {props.tool === 'laser' && (
        // The laser trail lives on its own canvas, above the ink: it is light, not ink, and it
        // is never part of the page. It is only mounted while the laser is in hand.
        <canvas
          data-layer="laser"
          ref={laserRef}
          width={devW}
          height={devH}
          style={{ ...layerStyle, cursor, pointerEvents: 'none' }}
        />
      )}
    </div>
  )
}

/* ---------------- local helpers ---------------- */

function topStrokeAt(strokes: Stroke[], x: number, y: number, radius: number): Stroke | null {
  for (let i = strokes.length - 1; i >= 0; i--) {
    const s = strokes[i]
    if (strokeHit(s, x, y, radius)) return s
    // A drawn shape answers to its whole frame, not just its outline: an unfilled rectangle
    // would otherwise have to be caught on a 2pt line to be moved or resized.
    if (s.shape) {
      const b = strokeBounds(s)
      if (b && x >= b.minX - radius && x <= b.maxX + radius && y >= b.minY - radius && y <= b.maxY + radius) return s
    }
  }
  return null
}
