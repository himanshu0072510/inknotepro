import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PDFDocumentProxy } from '../pdf'
import { loadOutline, loadPdf } from '../pdf'
import type { OutlineEntry, PdfDocument } from '../pdf'
import type { GestureSettings } from '../ink/gestures'
import { DEFAULT_GESTURES } from '../ink/gestures'
import { NIB_ORDER, NIB_PROFILES } from '../ink/nib'
import { DEFAULT_LASER } from '../ink/laser'
import { DEFAULT_RULER, PROTRACTOR_RADIUS, RULER_HEIGHT, RULER_LENGTH } from '../ink/ruler'
import { PressureCurve } from '../ink/pressure'
import type { EraserMode, InkOp, LaserSettings, NotebookMeta, Page, PaperSetup, PaperSizeId, PenType, ReadingSettings, RulerSettings, SaveState, ShapeKind, Stroke, TemplateId, TextFont, Tool } from '../types'
import { clamp, rotateStrokes, uid } from '../ink/util'
import { exportPagePng } from '../ink/render'
import { decodePicture, ensurePictures, pictureStroke, setPictureBitmap } from '../ink/image'
import { DEFAULT_TEXT_SIZE } from '../ink/text'
import { DEFAULT_PAPER_COLOR, notebookPaper, pageDims, paperDims } from '../paper'
import { notebookPdf } from '../pdf-export'
import { download, fileStem } from '../download'
import { deletePage as dbDeletePage, getFile, getNotebook, getPages, putImage, putNotebook, putPages } from '../store/db'
import PageView from './PageView'
import Toolbar from './Toolbar'
import ThumbsPanel from './ThumbsPanel'

const GESTURE_KEY = 'inknote.gestures'
const PEN_KEY = 'inknote.pen'
const PRESSURE_CURVE_KEY = 'inknote.pressureCurve'

function loadGestures(): GestureSettings {
  try {
    return { ...DEFAULT_GESTURES, ...(JSON.parse(localStorage.getItem(GESTURE_KEY) || '{}') as Partial<GestureSettings>) }
  } catch {
    return DEFAULT_GESTURES
  }
}

const PEN_TYPES: PenType[] = NIB_ORDER

function loadPenType(): PenType {
  try {
    const raw = localStorage.getItem(PEN_KEY)
    return PEN_TYPES.includes(raw as PenType) ? (raw as PenType) : 'ballpoint'
  } catch {
    return 'ballpoint'
  }
}

function loadPressureCurve(): PressureCurve {
  try {
    const raw = localStorage.getItem(PRESSURE_CURVE_KEY)
    return Object.values(PressureCurve).includes(raw as PressureCurve) ? (raw as PressureCurve) : PressureCurve.Linear
  } catch {
    return PressureCurve.Linear
  }
}

const PRESET_KEY = 'inknote.presets'

/** Colour and width per nib, plus the highlighter and eraser: switching tools keeps each one. */
interface Presets {
  pens: Record<PenType, { color: string; width: number; pressureCurve: PressureCurve }>
  hl: { color: string; width: number }
  eraserSize: number
  /** the eraser's shape: whole strokes, or only the part under it */
  eraserMode: EraserMode
  /** the eraser takes highlighter away only, leaving ink untouched */
  eraserHighlighterOnly: boolean
  /** the Shape tool's last shape, colour and weight */
  shape: { kind: ShapeKind; color: string; width: number }
  /** the Text tool's family, size and colour */
  text: { font: TextFont; size: number; color: string }
  /** the Laser pointer's colour, fade time and tail */
  laser: LaserSettings
  /** where the straight edge was left; it is never restored in hand (see RulerSettings) */
  ruler: RulerSettings
}

const DEFAULT_PRESETS: Presets = {
  pens: {
    ballpoint: { color: '#1a1a1e', width: 2.4, pressureCurve: PressureCurve.Linear },
    fineliner: { color: '#1a1a1e', width: 1.2, pressureCurve: PressureCurve.Const },
    gel: { color: '#1a1a1e', width: 2.4, pressureCurve: PressureCurve.Sqrt },
    fountain: { color: '#1a1a1e', width: 2.4, pressureCurve: PressureCurve.Sqrt },
    calligraphy: { color: '#1a1a1e', width: 2.4, pressureCurve: PressureCurve.Linear },
    marker: { color: '#1a1a1e', width: 4.5, pressureCurve: PressureCurve.Const },
    brush: { color: '#1a1a1e', width: 2.4, pressureCurve: PressureCurve.Cbrt },
    pencil: { color: '#5f6368', width: 2.4, pressureCurve: PressureCurve.Sqrt },
  },
  hl: { color: '#ffd60a', width: 22 },
  eraserSize: 16,
  eraserMode: 'stroke',
  eraserHighlighterOnly: false,
  shape: { kind: 'rect', color: '#1a1a1e', width: 2.4 },
  text: { font: 'sans', size: DEFAULT_TEXT_SIZE, color: '#1a1a1e' },
  laser: DEFAULT_LASER,
  ruler: DEFAULT_RULER,
}

function loadPresets(): Presets {
  try {
    const raw = JSON.parse(localStorage.getItem(PRESET_KEY) || '{}') as Partial<Presets>
    return {
      pens: { ...DEFAULT_PRESETS.pens, ...(raw.pens ?? {}) },
      hl: { ...DEFAULT_PRESETS.hl, ...(raw.hl ?? {}) },
      eraserSize: typeof raw.eraserSize === 'number' ? raw.eraserSize : DEFAULT_PRESETS.eraserSize,
      eraserMode: raw.eraserMode === 'partial' ? 'partial' : 'stroke',
      eraserHighlighterOnly: !!raw.eraserHighlighterOnly,
      shape: { ...DEFAULT_PRESETS.shape, ...(raw.shape ?? {}) },
      text: { ...DEFAULT_PRESETS.text, ...(raw.text ?? {}) },
      laser: { ...DEFAULT_PRESETS.laser, ...(raw.laser ?? {}) },
      ruler: { ...DEFAULT_PRESETS.ruler, ...(raw.ruler ?? {}), kind: 'off' },
    }
  } catch {
    return DEFAULT_PRESETS
  }
}

const READING_KEY = 'inknote.reading'

/** The gap between the two halves of a spread, measured in page units like the pages. */
const SPREAD_GAP = 28

/** Chrome that floats over the stage; a fitted page keeps clear of it. */
const FIT_CLEAR_SELECTORS = ['.toolbar-bottom', '.page-nav']

/** Breathing room between a fitted page and the screen edge or the floating chrome, in px. */
const FIT_PAD = 12

/**
 * How far the floating bottom chrome (the tool pill, the page nav) reaches up into the
 * stage. The pill is a sibling of the stage that overlays it, the page nav lives inside it,
 * so both are looked up from the document and tested against the stage rect.
 */
function bottomChromeInset(rect: DOMRect): number {
  let inset = 0
  for (const sel of FIT_CLEAR_SELECTORS) {
    const c = document.querySelector(sel)
    if (!(c instanceof HTMLElement)) continue
    const r = c.getBoundingClientRect()
    if (r.width > 0 && r.height > 0 && r.top > rect.top && r.top < rect.bottom) {
      inset = Math.max(inset, rect.bottom - r.top)
    }
  }
  return Math.min(inset, rect.height)
}

const DEFAULT_READING: ReadingSettings = { night: false, auto: false, spread: false, hand: 'right', theme: 'system', accent: 'book-cloth', paperTexture: 'none', density: 'cozy' }

/**
 * How the page is placed in the stage. `fill` covers it — the page is as wide as the screen
 * and runs past the bottom, the way a document reader shows a page, with no dead space around
 * it. `fit` shows the whole page, centred, for looking at (or writing on) the page as a whole.
 */
type ViewMode = 'fill' | 'fit'

/** Whether this device is asking for a dark appearance: the thing an auto night mode follows. */
function systemDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
}

function loadReading(): ReadingSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(READING_KEY) || '{}') as Partial<ReadingSettings>
    const auto = !!raw.auto
    const theme = raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system' ? raw.theme : 'system'
    return {
      // a remembered "follow the system" starts where the system is now, not where it was when
      // the preference was saved
      night: auto ? systemDark() : !!raw.night,
      auto,
      spread: !!raw.spread,
      hand: raw.hand === 'left' ? 'left' : 'right',
      theme,
      accent: raw.accent ?? 'book-cloth',
      paperTexture: raw.paperTexture ?? 'none',
      density: raw.density ?? 'cozy',
    }
  } catch {
    return { ...DEFAULT_READING, accent: 'book-cloth', paperTexture: 'none', density: 'cozy' }
  }
}

function saveReading(r: ReadingSettings): void {
  try {
    localStorage.setItem(READING_KEY, JSON.stringify(r))
  } catch {
    /* private mode: the setting just does not persist */
  }
}

function insertAt<T>(arr: T[], index: number, item: T): T[] {
  const out = [...arr]
  out.splice(Math.max(0, Math.min(index, out.length)), 0, item)
  return out
}

function applyOpToState(
  pages: Page[],
  meta: NotebookMeta,
  op: InkOp,
  dir: 1 | -1,
): { pages: Page[]; meta: NotebookMeta } {
  switch (op.kind) {
    case 'addStroke': {
      const np = pages.map((p) => {
        if (p.id !== op.pageId) return p
        if (dir === 1) {
          return p.strokes.some((s) => s.id === op.stroke.id) ? p : { ...p, strokes: [...p.strokes, op.stroke] }
        }
        return { ...p, strokes: p.strokes.filter((s) => s.id !== op.stroke.id) }
      })
      return { pages: np, meta }
    }
    case 'addStrokes': {
      const ids = new Set(op.strokes.map((s) => s.id))
      const np = pages.map((p) => {
        if (p.id !== op.pageId) return p
        if (dir === 1) {
          const known = new Set(p.strokes.map((s) => s.id))
          return { ...p, strokes: [...p.strokes, ...op.strokes.filter((s) => !known.has(s.id))] }
        }
        return { ...p, strokes: p.strokes.filter((s) => !ids.has(s.id)) }
      })
      return { pages: np, meta }
    }
    case 'removeStrokes': {
      const np = pages.map((p) => {
        if (p.id !== op.pageId) return p
        if (dir === 1) {
          const ids = new Set(op.entries.map((e) => e.stroke.id))
          return { ...p, strokes: p.strokes.filter((s) => !ids.has(s.id)) }
        }
        const strokes = [...p.strokes]
        const entries = [...op.entries].sort((a, b) => a.index - b.index)
        for (const e of entries) {
          strokes.splice(Math.min(e.index, strokes.length), 0, e.stroke)
        }
        return { ...p, strokes }
      })
      return { pages: np, meta }
    }
    case 'moveStrokes': {
      const ids = new Set(op.ids)
      const np = pages.map((p) => {
        if (p.id !== op.pageId) return p
        return {
          ...p,
          strokes: p.strokes.map((s) =>
            ids.has(s.id)
              ? {
                  ...s,
                  points: s.points.map((pt) => ({ ...pt, x: pt.x + dir * op.dx, y: pt.y + dir * op.dy })),
                }
              : s,
          ),
        }
      })
      return { pages: np, meta }
    }
    case 'addPage': {
      if (dir === 1) {
        return {
          pages: insertAt(pages, op.index, op.page),
          meta: { ...meta, pageIds: insertAt(meta.pageIds, op.index, op.page.id) },
        }
      }
      return {
        pages: pages.filter((p) => p.id !== op.page.id),
        meta: { ...meta, pageIds: meta.pageIds.filter((id) => id !== op.page.id) },
      }
    }
    case 'deletePage': {
      if (dir === 1) {
        return {
          pages: pages.filter((p) => p.id !== op.page.id),
          meta: { ...meta, pageIds: meta.pageIds.filter((id) => id !== op.page.id) },
        }
      }
      return {
        pages: insertAt(pages, op.index, op.page),
        meta: { ...meta, pageIds: insertAt(meta.pageIds, op.index, op.page.id) },
      }
    }
    case 'replaceStrokes': {
      const byId = new Map((dir === 1 ? op.after : op.before).map((s) => [s.id, s]))
      const np = pages.map((p) =>
        p.id !== op.pageId ? p : { ...p, strokes: p.strokes.map((s) => byId.get(s.id) ?? s) },
      )
      return { pages: np, meta }
    }
    case 'cutStrokes': {
      // the cut strokes leave and the pieces take their places: undo runs the same swap the
      // other way round, and both sides carry the index they sat at so the page comes back
      // exactly as it was
      const going = dir === 1 ? op.before : op.after
      const coming = dir === 1 ? op.after : op.before
      const np = pages.map((p) => {
        if (p.id !== op.pageId) return p
        const ids = new Set(going.map((e) => e.stroke.id))
        const strokes = p.strokes.filter((s) => !ids.has(s.id))
        for (const e of [...coming].sort((a, b) => a.index - b.index)) {
          strokes.splice(Math.max(0, Math.min(e.index, strokes.length)), 0, e.stroke)
        }
        return { ...p, strokes }
      })
      return { pages: np, meta }
    }
    case 'movePage': {
      // a reorder undoes itself by swapping the two indices
      const from = dir === 1 ? op.from : op.to
      const to = dir === 1 ? op.to : op.from
      const page = pages[from]
      if (!page || from === to) return { pages, meta }
      const np = [...pages]
      np.splice(from, 1)
      np.splice(Math.max(0, Math.min(to, np.length)), 0, page)
      const ids = [...meta.pageIds]
      const moved = ids[from]
      if (moved) {
        ids.splice(from, 1)
        ids.splice(Math.max(0, Math.min(to, ids.length)), 0, moved)
      }
      return { pages: np, meta: { ...meta, pageIds: ids } }
    }
    case 'turnPage': {
      // a turn carries both the sheet's sides and the ink: the op hands back the strokes as
      // they stood on either side of it, so undo puts the page back exactly as it was
      const rot = dir === 1 ? op.to : op.from
      const strokes = dir === 1 ? op.after : op.before
      const np = pages.map((p) => (p.id === op.pageId ? { ...p, pdfRotate: rot, strokes } : p))
      return { pages: np, meta }
    }
  }
}

export default function NotebookView({
  notebookId,
  onExit,
}: {
  notebookId: string
  onExit: () => void
}) {
  const [meta, setMeta] = useState<NotebookMeta | null>(null)
  const [pages, setPages] = useState<Page[]>([])
  const [current, setCurrent] = useState(0)
  const [loading, setLoading] = useState(true)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [outline, setOutline] = useState<OutlineEntry[] | null>(null)
  const pdfDispose = useRef<(() => void) | null>(null)

  const [tool, setTool] = useState<Tool>('pen')
  const [presets, setPresets] = useState<Presets>(loadPresets)
  const [penType, setPenType] = useState<PenType>(loadPenType)
  const [penPressureCurve, setPenPressureCurve] = useState<PressureCurve>(loadPressureCurve)
  // the live pen settings mirror the current nib's preset (and fall back to the defaults)
  const [penColor, setPenColor] = useState(() => presets.pens[penType].color)
  const [penWidth, setPenWidth] = useState(() => presets.pens[penType].width)
  const [hlColor, setHlColor] = useState(() => presets.hl.color)
  const [hlWidth, setHlWidth] = useState(() => presets.hl.width)
  const [shape, setShape] = useState(() => presets.shape)
  const [textStyle, setTextStyle] = useState(() => presets.text)
  const [eraserSize, setEraserSize] = useState(() => presets.eraserSize)
  const [eraserMode, setEraserMode] = useState<EraserMode>(() => presets.eraserMode)
  const [eraserHighlighterOnly, setEraserHighlighterOnly] = useState(() => presets.eraserHighlighterOnly)
  const [laser, setLaser] = useState(() => presets.laser)
  const [ruler, setRuler] = useState<RulerSettings>(() => ({ ...presets.ruler, kind: 'off' }))
  const [selection, setSelection] = useState<string[]>([])
  const [gestures, setGestures] = useState<GestureSettings>(loadGestures)
  /**
   * Whether a finger draws. It starts off: a finger on a tablet is usually the hand resting
   * on the page, not a request for ink, and a reader who wants to draw with a finger says so
   * with the hand button.
   */
  const [fingerDraws, setFingerDraws] = useState(false)

  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [renderScale, setRenderScale] = useState(() => Math.min(window.devicePixelRatio || 1, 2))
  const [showPages, setShowPages] = useState(false)
  /** the page alone on the screen: the toolbars and the rail step aside (`F`), Esc brings them back */
  const [focus, setFocus] = useState(false)
  const [spaceDown, setSpaceDown] = useState(false)
  const [toast, setToast] = useState<{ msg: string; id: number } | null>(null)

  const [undoStack, setUndoStack] = useState<InkOp[]>([])
  const [redoStack, setRedoStack] = useState<InkOp[]>([])

  const containerRef = useRef<HTMLDivElement>(null)
  const metaRef = useRef<NotebookMeta | null>(null)
  const pagesRef = useRef<Page[]>([])
  const currentRef = useRef(current)
  const zoomRef = useRef(zoom)
  const panRef = useRef(pan)
  const toolRef = useRef(tool)
  const pdfRef = useRef<PDFDocumentProxy | null>(null)
  /** the tool the stylus side button switched away from */
  const penPrevToolRef = useRef<Tool>('pen')
  const userZoomedRef = useRef(false)
  /** how the page was placed: filling the screen (the default) or showing the whole of it */
  const viewModeRef = useRef<ViewMode>('fill')
  /** the placement to come back to when the book (spread) view is switched off */
  const preSpreadModeRef = useRef<ViewMode>('fill')
  /** the stage size the last fit was made for: a resize refits a fitted page */
  const fitSizeRef = useRef({ w: 0, h: 0 })
  /** `place`, for callbacks defined before it (page turns and paper changes re-place the view). */
  const fitRef = useRef<() => void>(() => {})
  const pinchBaseRef = useRef<{ zoom: number; pan: { x: number; y: number }; cx0: number; cy0: number } | null>(null)
  /** accumulated scroll (px) on its way to becoming a page turn */
  const scrollAccRef = useRef(0)
  const lastTurnRef = useRef(0)
  const lastWheelRef = useRef(0)
  const pendingSaves = useRef(new Map<string, Page>())
  const saveTimers = useRef(new Map<string, number>())
  const metaSaveTimer = useRef<number | null>(null)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [savedAt, setSavedAt] = useState(0)
  const saveStateRef = useRef(saveState)
  /** the failed-write retry: how many attempts have been made, and the pending timer */
  const saveRetry = useRef({ attempt: 0, timer: null as number | null })
  /** settleSave schedules itself, so it needs a handle on its own latest closure */
  const settleSaveRef = useRef<() => void>(() => {})

  metaRef.current = meta
  pagesRef.current = pages
  saveStateRef.current = saveState
  pdfRef.current = pdf
  currentRef.current = current
  zoomRef.current = zoom
  panRef.current = pan
  toolRef.current = tool

  const [reading, setReading] = useState<ReadingSettings>(loadReading)
  const readingRef = useRef(reading)
  readingRef.current = reading

  // Apply theme to document (chrome) — separate from night mode (page content)
  useEffect(() => {
    const root = document.documentElement
    const theme = reading.theme
    if (theme === 'system') {
      root.removeAttribute('data-theme')
    } else {
      root.setAttribute('data-theme', theme)
    }
    // Apply accent theme
    if (reading.accent) {
      root.setAttribute('data-accent', reading.accent)
    } else {
      root.removeAttribute('data-accent')
    }
    // Apply paper texture
    if (reading.paperTexture && reading.paperTexture !== 'none') {
      root.setAttribute('data-paper', reading.paperTexture)
    } else {
      root.removeAttribute('data-paper')
    }
    // Apply density
    if (reading.density) {
      root.setAttribute('data-density', reading.density)
    } else {
      root.removeAttribute('data-density')
    }
  }, [reading.theme, reading.accent, reading.paperTexture, reading.density])

  // Follow system theme when set to 'system'
  useEffect(() => {
    if (reading.theme !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => {
      // Theme is 'system', so we don't set data-theme (CSS handles it via media query)
      // But we can trigger a re-render if needed for components that need to know
    }
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [reading.theme])

  const changeReading = useCallback(
    (patch: Partial<ReadingSettings>) => {
      setReading((r) => {
        const next = { ...r, ...patch }
        // Choosing night for yourself — the switch or `N` — is what the reader wanted, so it
        // ends the system link; turning the link on takes this device's answer straight away.
        if ('night' in patch) next.auto = false
        if (patch.auto) next.night = systemDark()
        // Theme change doesn't affect night/auto
        saveReading(next)
        return next
      })
    },
    [],
  )

  /** The device changed its mind while the link is on: follow it, without dropping the link. */
  const followSystem = useCallback(() => {
    setReading((r) => {
      if (!r.auto) return r
      const next = { ...r, night: systemDark() }
      saveReading(next)
      return next
    })
  }, [])

  // While the link is on, the page follows the device live. A change of the device's dark
  // setting is not a manual choice, so it leaves the link alone.
  useEffect(() => {
    if (!reading.auto) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', followSystem)
    return () => mq.removeEventListener('change', followSystem)
  }, [reading.auto, followSystem])

  // a spread is a book: the pages pair up (1,2), (3,4), so `current` is kept on the left half
  const spreadLeft = reading.spread ? current - (current % 2) : current
  const spreadRight = reading.spread && spreadLeft + 1 < pages.length ? spreadLeft + 1 : null
  const page = pages[spreadLeft] ?? null
  const pageRight = spreadRight === null ? null : (pages[spreadRight] ?? null)

  /* ------------------------------- loading ------------------------------- */

  useEffect(() => {
    let alive = true
    setLoading(true)
    void (async () => {
      const m = await getNotebook(notebookId)
      if (!m) {
        onExit()
        return
      }
      const ps = await getPages(m)
      let handle: PdfDocument | null = null
      if (m.pdfFileId) {
        const f = await getFile(m.pdfFileId)
        if (f) {
          try {
            handle = await loadPdf(f.data.slice(0))
          } catch {
            handle = null
          }
        }
      }
      // the document's own bookmark tree drives the contents popover
      const entries = handle ? await loadOutline(handle.doc) : []
      if (!alive) {
        handle?.destroy()
        return
      }
      pdfDispose.current?.()
      pdfDispose.current = handle ? handle.destroy : null
      setMeta(m)
      setPages(ps)
      setPdf(handle ? handle.doc : null)
      setOutline(entries.length ? entries : null)
      setCurrent(0)
      setSelection([])
      setUndoStack([])
      setRedoStack([])
      setLoading(false)
      showToast('Tip: scribble to erase · circle to select · draw & hold to snap · two-finger tap to undo')
    })()
    return () => {
      alive = false
    }
  }, [notebookId, onExit])

  useEffect(() => {
    return () => {
      pdfDispose.current?.()
      pdfDispose.current = null
    }
  }, [])

  /* The screen may not dim in the middle of a page: hold a wake lock while a notebook is
     open in the foreground. Unsupported or insecure contexts (plain-HTTP LAN) just fail. */
  useEffect(() => {
    let sentinel: WakeLockSentinel | null = null
    let alive = true
    const acquire = () => {
      if (!navigator.wakeLock) return
      void navigator.wakeLock.request('screen').then(
        (s) => {
          if (!alive) void s.release().catch(() => {})
          else sentinel = s
        },
        () => {
          /* denied or insecure: the screen sleeps as usual */
        },
      )
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !sentinel) acquire()
    }
    acquire()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      document.removeEventListener('visibilitychange', onVisible)
      void sentinel?.release().catch(() => {})
      sentinel = null
    }
  }, [])

  /* ------------------------------ persistence ---------------------------- */

  const schedulePageSave = useCallback((p: Page) => {
    pendingSaves.current.set(p.id, p)
    setSaveState((s) => (s === 'error' ? s : 'saving'))
    const t = saveTimers.current.get(p.id)
    if (t) window.clearTimeout(t)
    saveTimers.current.set(
      p.id,
      window.setTimeout(() => {
        saveTimers.current.delete(p.id)
        settleSaveRef.current()
      }, 350),
    )
  }, [])

  /**
   * A page that no longer exists is dropped from the save queue and from the store: the
   * debounce can outlive the page (undo of "add page", redo of "delete page"), and a page
   * row left behind is storage that never comes back.
   */
  const forgetPage = useCallback((id: string) => {
    pendingSaves.current.delete(id)
    const t = saveTimers.current.get(id)
    if (t) window.clearTimeout(t)
    saveTimers.current.delete(id)
    void dbDeletePage(id)
  }, [])

  const scheduleMetaSave = useCallback(() => {
    setSaveState((s) => (s === 'error' ? s : 'saving'))
    if (metaSaveTimer.current !== null) window.clearTimeout(metaSaveTimer.current)
    metaSaveTimer.current = window.setTimeout(() => {
      metaSaveTimer.current = null
      settleSaveRef.current()
    }, 500)
  }, [])

  /**
   * Write everything the debounce is holding, now. Returns false when the write failed; the
   * pending rows stay queued, so the retry — or the flush on exit — can try them again. A
   * stroke that looked saved and was not is the one failure this app cannot have.
   */
  const flushPending = useCallback(async (): Promise<boolean> => {
    const pages = [...pendingSaves.current.values()]
    const m = metaSaveTimer.current !== null ? metaRef.current : null
    pendingSaves.current.clear()
    for (const t of saveTimers.current.values()) window.clearTimeout(t)
    saveTimers.current.clear()
    if (metaSaveTimer.current !== null) window.clearTimeout(metaSaveTimer.current)
    metaSaveTimer.current = null
    try {
      if (pages.length) await putPages(pages)
      if (m) await putNotebook(m)
      return true
    } catch {
      for (const p of pages) pendingSaves.current.set(p.id, p)
      if (m && metaSaveTimer.current === null) metaSaveTimer.current = window.setTimeout(() => settleSaveRef.current(), 500)
      return false
    }
  }, [])

  /**
   * The save indicator and the automatic retry. A failed write keeps the notebook dirty until
   * it lands, with the delay doubling to 15s so a full device is not hit with a write a second.
   */
  const settleSave = useCallback(() => {
    void (async () => {
      const ok = await flushPending()
      if (ok) {
        saveRetry.current.attempt = 0
        if (saveRetry.current.timer !== null) {
          window.clearTimeout(saveRetry.current.timer)
          saveRetry.current.timer = null
        }
        setSaveState('saved')
        setSavedAt(Date.now())
        return
      }
      setSaveState('error')
      const delay = Math.min(1000 * 2 ** saveRetry.current.attempt, 15000)
      saveRetry.current.attempt += 1
      if (saveRetry.current.timer !== null) window.clearTimeout(saveRetry.current.timer)
      saveRetry.current.timer = window.setTimeout(() => settleSaveRef.current(), delay)
    })()
  }, [flushPending])
  settleSaveRef.current = settleSave

  /** Retry now, from the indicator, instead of waiting out the backoff. */
  const retrySaveNow = useCallback(() => {
    saveRetry.current.attempt = 0
    if (saveRetry.current.timer !== null) {
      window.clearTimeout(saveRetry.current.timer)
      saveRetry.current.timer = null
    }
    setSaveState('saving')
    settleSaveRef.current()
  }, [])

  /** Nothing queued may die with the tab: a hidden tab or an unmount writes it out. */
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flushPending()
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [flushPending])

  useEffect(() => () => void flushPending(), [flushPending])

  /**
   * Reloading in the middle of the debounce asks first, and so does reloading while a failed
   * write is still queued. The prompt is the browser's own; there is no window to style.
   */
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const queued = pendingSaves.current.size > 0 || metaSaveTimer.current !== null
      if (queued || saveStateRef.current === 'error') {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  /** Back to the library: write what is queued first, so leaving cannot lose a stroke. */
  const leave = useCallback(() => {
    void flushPending()
    onExit()
  }, [flushPending, onExit])

  const showToast = useCallback((msg: string) => {
    setToast({ msg, id: Date.now() })
  }, [])

  /** Focus mode: the page alone on the screen, the toolbars and the rail step aside. The
   *  toolbar's button and `F` do the same thing; Esc (and `F` again) brings the chrome back. */
  const toggleFocus = useCallback(() => {
    const next = !focus
    setFocus(next)
    showToast(next ? 'Focus mode on — F or Esc to leave' : 'Focus mode off')
  }, [focus, showToast])

  useEffect(() => {
    if (!toast) return
    const t = window.setTimeout(() => setToast(null), 2400)
    return () => window.clearTimeout(t)
  }, [toast])

  /* ------------------------------- mutations ------------------------------ */

  const touchAndRecord = useCallback(
    (op: InkOp) => {
      const m = metaRef.current
      const ps = pagesRef.current
      if (!m) return
      const updatedMeta = { ...m, updatedAt: Date.now() }
      const { pages: np, meta: nm } = applyOpToState(ps, updatedMeta, op, 1)
      setPages(np)
      setMeta(nm)
      const affected = op.kind === 'addPage' || op.kind === 'deletePage' ? op.page.id : op.pageId
      const aff = np.find((p) => p.id === affected)
      if (aff) schedulePageSave(aff)
      if (op.kind === 'deletePage') forgetPage(op.page.id)
      scheduleMetaSave()
    },
    [schedulePageSave, scheduleMetaSave, forgetPage],
  )

  const commitInk = useCallback(
    (_nextStrokes: Stroke[], op: InkOp) => {
      setUndoStack((s) => [...s, op])
      setRedoStack([])
      touchAndRecord(op)
    },
    [touchAndRecord],
  )

  const undo = useCallback(() => {
    setUndoStack((stack) => {
      if (!stack.length) return stack
      const op = stack[stack.length - 1]
      const m = metaRef.current
      if (!m) return stack
      const { pages: np, meta: nm } = applyOpToState(pagesRef.current, m, op, -1)
      setPages(np)
      setMeta(nm)
      const affected = op.kind === 'addPage' || op.kind === 'deletePage' ? op.page.id : op.pageId
      const aff = np.find((p) => p.id === affected)
      if (aff) schedulePageSave(aff)
      if (op.kind === 'addPage') forgetPage(op.page.id)
      scheduleMetaSave()
      setRedoStack((r) => [...r, op])
      setSelection((sel) => sel.filter((id) => np.some((p) => p.strokes.some((s) => s.id === id))))
      return stack.slice(0, -1)
    })
  }, [schedulePageSave, scheduleMetaSave, forgetPage])

  const redo = useCallback(() => {
    setRedoStack((stack) => {
      if (!stack.length) return stack
      const op = stack[stack.length - 1]
      const m = metaRef.current
      if (!m) return stack
      const { pages: np, meta: nm } = applyOpToState(pagesRef.current, m, op, 1)
      setPages(np)
      setMeta(nm)
      const affected = op.kind === 'addPage' || op.kind === 'deletePage' ? op.page.id : op.pageId
      const aff = np.find((p) => p.id === affected)
      if (aff) schedulePageSave(aff)
      if (op.kind === 'deletePage') forgetPage(op.page.id)
      scheduleMetaSave()
      setUndoStack((u) => [...u, op])
      return stack.slice(0, -1)
    })
  }, [schedulePageSave, scheduleMetaSave, forgetPage])

  /* ------------------------------- selection ------------------------------ */

  const deleteSelection = useCallback(() => {
    const p = pagesRef.current[current]
    if (!p || !selection.length) return
    const selSet = new Set(selection)
    const entries = p.strokes
      .map((s, index) => ({ stroke: s, index }))
      .filter(({ stroke }) => selSet.has(stroke.id))
    if (!entries.length) return
    commitInk([], { kind: 'removeStrokes', pageId: p.id, entries })
    setSelection([])
    showToast(`Deleted ${entries.length} stroke${entries.length > 1 ? 's' : ''}`)
  }, [selection, current, commitInk, showToast])

  const duplicateSelection = useCallback(() => {
    const p = pagesRef.current[current]
    if (!p || !selection.length) return
    const selSet = new Set(selection)
    const copies: Stroke[] = p.strokes
      .filter((s) => selSet.has(s.id))
      .map((s) => ({
        ...s,
        id: uid('s_'),
        points: s.points.map((pt) => ({ ...pt, x: pt.x + 16, y: pt.y + 16 })),
      }))
    if (!copies.length) return
    commitInk([], { kind: 'addStrokes', pageId: p.id, strokes: copies })
    setSelection(copies.map((c) => c.id))
    showToast(`Duplicated ${copies.length} stroke${copies.length > 1 ? 's' : ''}`)
  }, [selection, current, commitInk, showToast])

  /** Cut/copy/paste diagonally across pages: the clipboard outlives the page turn. */
  const [clipboardCount, setClipboardCount] = useState(0)
  const clipboardRef = useRef<{ strokes: Stroke[]; fromPageId: string } | null>(null)

  const copySelection = useCallback(() => {
    const p = pagesRef.current[current]
    if (!p || !selection.length) return
    const selSet = new Set(selection)
    const picked = p.strokes.filter((s) => selSet.has(s.id))
    if (!picked.length) return
    clipboardRef.current = { strokes: picked, fromPageId: p.id }
    setClipboardCount(picked.length)
    showToast(`Copied ${picked.length} stroke${picked.length > 1 ? 's' : ''}`)
  }, [selection, current, showToast])

  const cutSelection = useCallback(() => {
    const p = pagesRef.current[current]
    if (!p || !selection.length) return
    const selSet = new Set(selection)
    const entries = p.strokes
      .map((s, index) => ({ stroke: s, index }))
      .filter(({ stroke }) => selSet.has(stroke.id))
    if (!entries.length) return
    clipboardRef.current = { strokes: entries.map((e) => e.stroke), fromPageId: p.id }
    setClipboardCount(entries.length)
    commitInk([], { kind: 'removeStrokes', pageId: p.id, entries })
    setSelection([])
    showToast(`Cut ${entries.length} stroke${entries.length > 1 ? 's' : ''}`)
  }, [selection, current, commitInk, showToast])

  const pasteClipboard = useCallback(() => {
    const m = metaRef.current
    const p = pagesRef.current[current]
    const clip = clipboardRef.current
    if (!m || !p || !clip?.strokes.length) return
    // pasting back onto its own page lands just off the original, so the copy is visible
    const off = clip.fromPageId === p.id ? 16 : 0
    const copies: Stroke[] = clip.strokes.map((s) => ({
      ...s,
      id: uid('s_'),
      points: s.points.map((pt) => ({ ...pt, x: pt.x + off, y: pt.y + off })),
    }))
    commitInk([], { kind: 'addStrokes', pageId: p.id, strokes: copies })
    setTool('select')
    setSelection(copies.map((c) => c.id))
    showToast(`Pasted ${copies.length} stroke${copies.length > 1 ? 's' : ''}`)
  }, [current, commitInk, showToast])

  /**
   * Place a picture on the page: centred, fitted to the sheet, and handed straight to the
   * select tool so its grips are there to be used. The bitmap is decoded before anything is
   * written — a file the browser cannot read never reaches a page — and only then does the
   * stroke that stands on it join the page, in one undoable step.
   */
  const insertImage = useCallback(
    async (file: File) => {
      const m = metaRef.current
      const p = pagesRef.current[current]
      if (!m || !p) return
      if (!file.type.startsWith('image/')) {
        showToast('That file is not a picture')
        return
      }
      try {
        const data = await file.arrayBuffer()
        const bmp = await decodePicture(data, file.type)
        const fileId = uid('img_')
        await putImage({ id: fileId, notebookId: m.id, name: file.name, mime: file.type, data })
        setPictureBitmap(fileId, bmp)
        const d = pageDims(p, m)
        const stroke = pictureStroke({
          fileId,
          naturalW: bmp.width,
          naturalH: bmp.height,
          pageW: d.w,
          pageH: d.h,
        })
        commitInk([], { kind: 'addStroke', pageId: p.id, stroke })
        setTool('select')
        setSelection([stroke.id])
        showToast('Picture placed — drag it to move it, a corner to resize it')
      } catch (err) {
        showToast(`That picture could not be read: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
    [current, commitInk, showToast],
  )

  /**
   * A picture on the system clipboard lands on the page. Copying a screenshot and pressing
   * Ctrl+V is the quickest way in, and the paste event is the only place those bytes can be
   * read: the browser hands over an image file, exactly as if it had come from the picker.
   * Only images are taken, so pasting text keeps going wherever it was meant to go.
   */
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'))
      const file = item?.getAsFile()
      if (!file) return
      e.preventDefault()
      void insertImage(file)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [insertImage])

  /** The selection was dragged by a corner or the rotate stem: same strokes, new shape. */
  const transformStrokes = useCallback(
    (before: Stroke[], after: Stroke[]) => {
      const p = pagesRef.current[current]
      if (!p || !before.length || !after.length) return
      commitInk([], { kind: 'replaceStrokes', pageId: p.id, before, after })
    },
    [current, commitInk],
  )

  /* --------------------------------- pages -------------------------------- */

  const addPage = useCallback(() => {
    const ps = pagesRef.current
    const m = metaRef.current
    if (!m) return
    const src = ps[current]
    const template = src?.template ?? 'lined'
    // a new page follows the one it was added after: same paper, same colour, same template
    const p: Page = { id: uid('p_'), notebookId: m.id, template, paper: src?.paper, color: src?.color, strokes: [] }
    const index = current + 1
    commitInk([], { kind: 'addPage', page: p, index })
    setCurrent(Math.min(index, ps.length))
    showToast('Page added')
  }, [current, commitInk, showToast])

  const removePage = useCallback(
    (index: number) => {
      const ps = pagesRef.current
      if (ps.length <= 1) {
        showToast('Cannot delete the last page')
        return
      }
      const p = ps[index]
      if (!p) return
      commitInk([], { kind: 'deletePage', page: p, index })
      setCurrent((c) => Math.max(0, Math.min(c >= index ? c - 1 : c, ps.length - 2)))
      setSelection([])
      showToast('Page deleted')
    },
    [commitInk, showToast],
  )

  /** Reorder the rail by one slot, undoably. */
  const movePage = useCallback(
    (index: number, delta: number) => {
      const ps = pagesRef.current
      const to = index + delta
      const p = ps[index]
      if (!p || to < 0 || to >= ps.length) return
      commitInk([], { kind: 'movePage', pageId: p.id, from: index, to })
      setCurrent(to)
      setSelection([])
      showToast(delta < 0 ? 'Page moved up' : 'Page moved down')
    },
    [commitInk, showToast],
  )

  /** Copy a page together with its ink, right after the original. */
  const duplicatePage = useCallback(
    (index: number) => {
      const m = metaRef.current
      const ps = pagesRef.current
      const src = ps[index]
      if (!m || !src) return
      const copy: Page = {
        id: uid('p_'),
        notebookId: m.id,
        template: src.template,
        pdfPageIndex: src.pdfPageIndex,
        paper: src.paper,
        color: src.color,
        strokes: src.strokes.map((s) => ({
          ...s,
          id: uid('s_'),
          points: s.points.map((pt) => ({ ...pt })),
        })),
      }
      commitInk([], { kind: 'addPage', page: copy, index: index + 1 })
      setCurrent(Math.min(index + 1, ps.length))
      setSelection([])
      showToast('Page duplicated')
    },
    [commitInk, showToast],
  )

  /**
   * Turn a PDF page a quarter in the rail. The sheet drops its sides and the ink turns with the
   * paper, so a sideways scan comes upright without the notes already on it ending up on their ear.
   */
  const rotatePage = useCallback(
    (index: number) => {
      const m = metaRef.current
      const p = pagesRef.current[index]
      if (!m || !p || p.pdfPageIndex === undefined) return
      const from = (((p.pdfRotate ?? 0) % 360) + 360) % 360
      const to = (from + 90) % 360
      const d = pageDims(p, m)
      // turn the ink about the old sheet's centre, then carry it onto the new frame's
      const turned = rotateStrokes(p.strokes, d.w / 2, d.h / 2, Math.PI / 2).map((s) => ({
        ...s,
        points: s.points.map((pt) => ({
          ...pt,
          x: pt.x + (d.h - d.w) / 2,
          y: pt.y + (d.w - d.h) / 2,
        })),
      }))
      commitInk([], { kind: 'turnPage', pageId: p.id, from, to, before: p.strokes, after: turned })
      showToast(to === 0 ? 'Page turned back upright' : 'Page turned 90°')
    },
    [commitInk, showToast],
  )

  /**
   * Paper setup for the current page — or for every page at once, when that is asked for.
   * PDF pages keep the document's own geometry: applying to all means the blank pages take
   * the chosen paper while the imported ones stay as they are.
   */
  const applyPageSetup = useCallback(
    (
      next: { size: PaperSizeId; landscape: boolean; color: string; template: TemplateId },
      all: boolean,
    ) => {
      const m = metaRef.current
      const ps = pagesRef.current
      if (!m) return
      const i = currentRef.current
      const cur = ps[i]
      if (!cur) return
      const isPdf = (p: Page) => p.pdfPageIndex !== undefined
      const paper: PaperSetup = { size: next.size, landscape: next.landscape }
      const before = pageDims(cur, m)
      const after = paperDims(paper)
      const sizeChanged = Math.abs(before.w - after.w) > 1 || Math.abs(before.h - after.h) > 1

      let np: Page[]
      let nm: NotebookMeta
      if (all) {
        if (ps.some(isPdf)) {
          np = ps.map((p) => (isPdf(p) ? p : { ...p, paper, template: next.template }))
          nm = { ...m, color: next.color, updatedAt: Date.now() }
        } else {
          // with no PDF in the way every page follows the notebook again, overrides cleared
          np = ps.map((p) => {
            const copy: Page = { ...p, template: next.template }
            delete copy.paper
            delete copy.color
            return copy
          })
          nm = { ...m, paper, color: next.color, pageW: after.w, pageH: after.h, updatedAt: Date.now() }
        }
      } else {
        const updated: Page = { ...cur, template: next.template, color: next.color }
        // only write a paper override when the geometry actually changes: picking a colour
        // on a page that follows the notebook's own size must not freeze that size onto it
        if (!isPdf(cur) && sizeChanged) updated.paper = paper
        np = ps.map((p, j) => (j === i ? updated : p))
        nm = { ...m, updatedAt: Date.now() }
      }
      setPages(np)
      setMeta(nm)
      const toSave: Page[] = all ? np : np.slice(i, i + 1)
      for (const p of toSave) schedulePageSave(p)
      scheduleMetaSave()
      showToast(all ? 'Paper applied to every page' : 'Page updated')
      if (sizeChanged) requestAnimationFrame(() => fitRef.current())
    },
    [schedulePageSave, scheduleMetaSave, showToast],
  )

  /** The PDF pages either side of the reader, warmed so a turn shows a finished raster. */
  const prefetchPdf = useMemo(() => {
    const out: number[] = []
    const left = reading.spread ? current - (current % 2) : current
    // a spread shows two pages and the next/previous spread another two, so warm those
    const deltas = reading.spread ? [1, 2, 3, -1, -2] : [1, -1]
    for (const delta of deltas) {
      const idx = pages[left + delta]?.pdfPageIndex
      if (idx !== undefined) out.push(idx)
    }
    return out.join(',')
  }, [pages, current, reading.spread])

  const goTo = useCallback((i: number) => {
    const ps = pagesRef.current
    const m = metaRef.current
    // with a spread open the reader lands on the pair that holds the page they asked for
    const j = readingRef.current.spread ? i - (i % 2) : i
    const to = Math.max(0, Math.min(j, ps.length - 1))
    const from = ps[currentRef.current]
    const next = ps[to]
    setCurrent(to)
    setSelection([])
    // a notebook can mix paper sizes: a fitted page follows the size of the page it lands on
    if (m && from && next && !userZoomedRef.current) {
      const a = pageDims(from, m)
      const b = pageDims(next, m)
      if (Math.abs(a.w - b.w) > 1 || Math.abs(a.h - b.h) > 1) {
        requestAnimationFrame(() => {
          if (!userZoomedRef.current) fitRef.current()
        })
      }
    }
  }, [])

  /** Jump to whichever page holds a PDF page: a bookmark click, or a page number. */
  const jumpToPdfPage = useCallback(
    (pdfPageIndex: number) => {
      const ps = pagesRef.current
      let found = ps.findIndex((p) => p.pdfPageIndex === pdfPageIndex)
      if (found < 0) {
        // a bookmark aimed at a page the notebook does not hold: take the last one before it
        for (let i = 0; i < ps.length; i++) {
          const pi = ps[i].pdfPageIndex
          if (pi !== undefined && pi <= pdfPageIndex) found = i
        }
      }
      goTo(found < 0 ? 0 : found)
    },
    [goTo],
  )

  /* --------------------------------- viewport ------------------------------ */

  /**
   * The resolution the page's own layers are painted at. It follows the *device*, not the
   * zoom: a canvas that is re-allocated on every zoom step is a fresh multi-megabyte buffer
   * (and a full repaint) each time the reader lets go of the zoom, which is what makes a
   * tablet stumble. The zoom is a plain transform over that canvas, and the block mode (see
   * `LayerGeom`) takes over as soon as the reader is close enough for the display's own
   * resolution to matter.
   */
  useEffect(() => {
    const t = window.setTimeout(() => {
      setRenderScale(Math.min(window.devicePixelRatio || 1, 2))
    }, 180)
    return () => window.clearTimeout(t)
  }, [zoom])

  /** Slide the freshly opened page in, so a scroll-turn is visible rather than a jump. */
  const flashTurn = useCallback((dir: 1 | -1) => {
    const el = containerRef.current?.querySelector('.page-shadow')
    if (!(el instanceof HTMLElement)) return
    el.classList.remove('turn-next', 'turn-prev')
    void el.offsetWidth // restart the animation
    el.classList.add(dir > 0 ? 'turn-next' : 'turn-prev')
    window.setTimeout(() => el.classList.remove('turn-next', 'turn-prev'), 260)
  }, [])

  /**
   * The size of what is on screen right now, in page units: the current page, or the pair a
   * spread shows. Pages can carry their own paper, so geometry is always asked per page.
   */
  const viewSize = useCallback(() => {
    const m = metaRef.current
    const ps = pagesRef.current
    const i = currentRef.current
    const left = ps[i]
    if (!m || !left) return { w: 0, h: 0 }
    const dl = pageDims(left, m)
    const two = readingRef.current.spread && i - (i % 2) + 1 < ps.length
    const right = two ? ps[i + 1] : undefined
    if (!right) return dl
    const dr = pageDims(right, m)
    return { w: dl.w + SPREAD_GAP + dr.w, h: Math.max(dl.h, dr.h) }
  }, [])

  /**
   * Where a zoomed page sits: centred when it is smaller than the stage, held against the
   * edges when it is bigger. Without this a zoom-out left the page wherever the anchor point
   * happened to be — off centre, and staying there, which is what made zooming out feel like
   * the page was slipping out of its place.
   */
  const settlePan = useCallback(
    (nz: number, nx: number, ny: number) => {
      const el = containerRef.current
      if (!el) return { x: nx, y: ny }
      const { w: wide, h: tall } = viewSize()
      if (!wide || !tall) return { x: nx, y: ny }
      const rect = el.getBoundingClientRect()
      const freeH = rect.height - bottomChromeInset(rect)
      const pw = wide * nz
      const ph = tall * nz
      return {
        x: pw <= rect.width - 1 ? (rect.width - pw) / 2 : clamp(nx, rect.width - pw, 0),
        y: ph <= freeH - 1 ? FIT_PAD + Math.max(0, (freeH - FIT_PAD * 2 - ph) / 2) : clamp(ny, rect.height - ph, 0),
      }
    },
    [viewSize],
  )

  const turnPage = useCallback(
    (dir: 1 | -1) => {
      const ps = pagesRef.current
      const step = readingRef.current.spread ? 2 : 1
      const from = readingRef.current.spread ? currentRef.current - (currentRef.current % 2) : currentRef.current
      const i = from + dir * step
      scrollAccRef.current = 0
      lastTurnRef.current = performance.now()
      if (i < 0 || i >= ps.length) {
        showToast(dir > 0 ? 'Last page' : 'First page')
        return
      }
      goTo(i)
      flashTurn(dir)
      // reading on when the page is taller than the viewport: land on the edge you are heading
      // towards instead of keeping the previous page's scroll position
      const el = containerRef.current
      const m = metaRef.current
      const target = pagesRef.current[i]
      if (el && m && target) {
        const rect = el.getBoundingClientRect()
        const ph = pageDims(target, m).h * zoomRef.current
        if (ph > rect.height - 4) {
          const minY = Math.min(rect.height - ph, 0)
          const maxY = Math.max(rect.height - ph, 0)
          setPan((p) => ({ ...p, y: dir > 0 ? maxY : minY }))
        }
      }
    },
    [goTo, flashTurn, showToast],
  )

  /**
   * Accumulate scroll until it is decisive, then turn. A cooldown keeps one long flick from
   * skipping several pages, and the idle gap between two flicks starts a fresh count.
   */
  const scrollTurn = useCallback(
    (delta: number) => {
      if (!Number.isFinite(delta) || delta === 0) return
      if (performance.now() - lastTurnRef.current < 240) return
      let acc = scrollAccRef.current
      if (delta * acc < 0) acc = 0 // direction reversed: count from here
      acc += delta
      if (Math.abs(acc) < 100) {
        scrollAccRef.current = acc
        return
      }
      const dir: 1 | -1 = acc > 0 ? 1 : -1
      scrollAccRef.current = clamp(acc - dir * 100, -400, 400)
      turnPage(dir)
    },
    [turnPage],
  )

  /**
   * Scroll the viewport, the way a document reader does: the page pans while there is
   * something to pan to, and a further scroll at the edge turns the page. When the page
   * already fits, a vertical scroll turns straight away. Deltas use the wheel convention
   * (positive = scroll down/right = towards the next page).
   */
  const scrollBy = useCallback(
    (dx: number, dy: number) => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const z = zoomRef.current
      const view = viewSize()
      if (!view.w || !view.h) return
      const pw = view.w * z
      const ph = view.h * z
      if (ph <= rect.height - 4 && Math.abs(dy) >= Math.abs(dx)) {
        scrollTurn(dy)
        return
      }
      const p = panRef.current
      const minX = Math.min(rect.width - pw, 0)
      const maxX = Math.max(rect.width - pw, 0)
      const minY = Math.min(rect.height - ph, 0)
      const maxY = Math.max(rect.height - ph, 0)
      const nx = clamp(p.x - dx, minX, maxX)
      const ny = clamp(p.y - dy, minY, maxY)
      const usedY = ny - p.y
      const usedX = nx - p.x
      if (usedX !== 0 || usedY !== 0) {
        panRef.current = { x: nx, y: ny }
        setPan(panRef.current)
      }
      // with nowhere left to scroll, the rest of the scroll turns the page
      const leftY = -dy - usedY
      const leftX = -dx - usedX
      if (Math.abs(leftY) > 0.5) scrollTurn(-leftY)
      else if (Math.abs(leftX) > 0.5) scrollTurn(-leftX)
    },
    [scrollTurn, viewSize],
  )

  const zoomAtPoint = useCallback(
    (factor: number, clientX: number, clientY: number) => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const cx = clientX - rect.left
      const cy = clientY - rect.top
      const z = zoomRef.current
      const nz = clamp(z * factor, 0.3, 4)
      const p = panRef.current
      setZoom(nz)
      setPan(settlePan(nz, cx - (cx - p.x) * (nz / z), cy - (cy - p.y) * (nz / z)))
      userZoomedRef.current = true
    },
    [settlePan],
  )

  /**
   * Put the page in the stage: `fill` covers the screen with it (edge to edge horizontally,
   * past the bottom vertically, so a portrait page is read by panning down it — no dead space
   * around the paper), `fit` shows the whole page clear of the floating chrome. A refit after
   * a resize, a paper change or a page turn honours whichever the reader is in.
   */
  const place = useCallback(
    (mode: ViewMode) => {
      const el = containerRef.current
      if (!el) return
      const { w: wide, h: tall } = viewSize()
      if (!wide || !tall) return
      const rect = el.getBoundingClientRect()
      const freeH = rect.height - bottomChromeInset(rect)
      const z =
        mode === 'fill'
          ? clamp(Math.max(rect.width / wide, rect.height / tall), 0.3, 4)
          : clamp(Math.min((rect.width - FIT_PAD * 2) / wide, (freeH - FIT_PAD * 2) / tall), 0.3, 1.6)
      setZoom(z)
      setPan({
        // filled, the page is read from its top-left corner (whatever overflows is panned to);
        // fitted, it is centred in the band the floating chrome leaves free
        x: mode === 'fill' ? 0 : (rect.width - wide * z) / 2,
        y:
          mode === 'fill'
            ? Math.max(0, (rect.height - tall * z) / 2)
            : FIT_PAD + Math.max(0, (freeH - FIT_PAD * 2 - tall * z) / 2),
      })
      viewModeRef.current = mode
      userZoomedRef.current = false
      fitSizeRef.current = { w: rect.width, h: rect.height }
    },
    [viewSize],
  )
  const fit = useCallback(() => place('fit'), [place])
  const fillScreen = useCallback(() => place('fill'), [place])
  fitRef.current = () => place(viewModeRef.current)

  /** Two pages on screen; the left half keeps the page the reader is on. */
  const toggleSpread = useCallback(
    (on: boolean) => {
      // a spread is two pages wide: filling the screen with the pair would cut it off, so the
      // book view is always the whole pair — and turning it off returns to how the reader had it
      preSpreadModeRef.current = viewModeRef.current
      changeReading({ spread: on })
      if (on) setCurrent((c) => c - (c % 2))
      // the view has to be refitted: the page(s) just changed width
      requestAnimationFrame(() => (on ? fit() : place(preSpreadModeRef.current)))
    },
    [changeReading, fit, place],
  )

  const zoomCenter = useCallback(
    (factor: number) => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      // zoom about the centre of the band a fitted page sits in, so zooming from the fit
      // grows the page in place instead of drifting it towards the floating tool pill
      zoomAtPoint(factor, rect.left + rect.width / 2, rect.top + (rect.height - bottomChromeInset(rect)) / 2)
    },
    [zoomAtPoint],
  )

  useEffect(() => {
    if (!loading) place(viewModeRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading])

  /**
   * A fitted page follows the screen: rotating a tablet or resizing the window refits it,
   * so the page keeps filling the screen on every device — until the reader takes the zoom
   * over themselves. It stays put while an editable field has focus, because a soft keyboard
   * resizing the viewport mid-rename must not rescale the page under the reader.
   */
  useEffect(() => {
    if (loading) return
    const el = containerRef.current
    if (!el) return
    let raf = 0
    const schedule = () => {
      window.cancelAnimationFrame(raf)
      raf = window.requestAnimationFrame(() => {
        if (userZoomedRef.current) return
        const a = document.activeElement
        if (a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement) return
        const r = el.getBoundingClientRect()
        if (Math.abs(r.width - fitSizeRef.current.w) < 1 && Math.abs(r.height - fitSizeRef.current.h) < 1) return
        place(viewModeRef.current)
      })
    }
    const ro = new ResizeObserver(schedule)
    ro.observe(el)
    // the soft keyboard may only have been up while a field was focused: refit when it drops
    document.addEventListener('focusout', schedule)
    return () => {
      ro.disconnect()
      document.removeEventListener('focusout', schedule)
      window.cancelAnimationFrame(raf)
    }
  }, [loading, place])

  useEffect(() => {
    // the stage only exists once the notebook is open, and the callbacks below are stable,
    // so re-attach when loading finishes
    if (loading) return
    const el = containerRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (e.ctrlKey || e.metaKey) {
        zoomAtPoint(e.deltaY < 0 ? 1.09 : 0.92, e.clientX, e.clientY)
        return
      }
      // some mice/trackpads report deltas in lines or pages, not pixels
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1
      const now = performance.now()
      if (now - lastWheelRef.current > 350) scrollAccRef.current = 0 // a new flick
      lastWheelRef.current = now
      scrollBy(e.deltaX * k, e.deltaY * k)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [loading, zoomAtPoint, scrollBy])

  const onPinchStart = useCallback((cx: number, cy: number) => {
    pinchBaseRef.current = { zoom: zoomRef.current, pan: panRef.current, cx0: cx, cy0: cy }
  }, [])

  /**
   * Zoom about the focal point that was under the fingers when the pinch *started*. Anchoring
   * to the live midpoint (as before) meant every bit of finger drift panned the page while it
   * was scaling, so the page wandered under the hand; a frozen anchor keeps it still.
   */
  const onPinchMove = useCallback(
    (g: { scale: number; cx: number; cy: number }) => {
      const b = pinchBaseRef.current
      const el = containerRef.current
      if (!b || !el) return
      const rect = el.getBoundingClientRect()
      const nz = clamp(b.zoom * g.scale, 0.3, 4)
      const ux = (b.cx0 - rect.left - b.pan.x) / b.zoom
      const uy = (b.cy0 - rect.top - b.pan.y) / b.zoom
      setZoom(nz)
      setPan(settlePan(nz, b.cx0 - rect.left - ux * nz, b.cy0 - rect.top - uy * nz))
      userZoomedRef.current = true
    },
    [settlePan],
  )

  const onPinchEnd = useCallback(() => {
    pinchBaseRef.current = null
  }, [])

  const onPanMove = useCallback((dx: number, dy: number) => {
    setPan((p) => ({ x: p.x + dx, y: p.y + dy }))
  }, [])

  /** A finger or two-finger drag: pointer deltas, so a drag down reveals the page above. */
  const onScrollMove = useCallback(
    (dx: number, dy: number) => {
      scrollBy(-dx, -dy)
    },
    [scrollBy],
  )

  const onScrollEnd = useCallback(() => {
    scrollAccRef.current = 0
  }, [])

  /** Picking a tool, which is not quite the same as setting the state: the Text tool reads the
   *  document, and an ink selection left over from the Select tool would have Ctrl+C copying
   *  strokes instead of the words under the pointer. */
  const pickTool = useCallback((t: Tool) => {
    if (t === 'text') setSelection([])
    setTool(t)
  }, [])

  /** Write the per-tool presets through to localStorage. */
  const savePresets = useCallback((next: Presets) => {
    setPresets(next)
    try {
      localStorage.setItem(PRESET_KEY, JSON.stringify(next))
    } catch {
      /* private mode */
    }
  }, [])

  /**
   * Lay the edge down. Its knobs have to stay on the page, or the ruler becomes something you
   * can see and cannot grab: wherever it is moved or turned, both the move knob (the origin)
   * and the turn knob (one edge-length away) are kept on the sheet. A change of kind also
   * brings the whole face on — the two anchors are different points (a ruler's left end, a
   * protractor's centre), so the same place is not the same fit.
   */
  const placeRuler = useCallback(
    (patch: Partial<RulerSettings>) => {
      const next: RulerSettings = { ...ruler, ...patch }
      const p = pagesRef.current[current]
      const m = metaRef.current
      const d = p && m ? pageDims(p, m) : null
      if (d) {
        const pad = 14
        const radius = next.kind === 'protractor' ? PROTRACTOR_RADIUS : 0
        const reach = next.kind === 'protractor' ? PROTRACTOR_RADIUS : RULER_LENGTH
        const down = next.kind === 'protractor' ? PROTRACTOR_RADIUS : RULER_HEIGHT
        const kx = Math.cos(next.angle) * reach
        const ky = Math.sin(next.angle) * reach
        let loX = pad - Math.min(0, kx)
        let hiX = d.w - pad - Math.max(0, kx)
        let loY = pad - Math.min(0, ky)
        let hiY = d.h - pad - Math.max(0, ky)
        if (patch.kind !== undefined && patch.kind !== ruler.kind) {
          loX = Math.max(loX, radius + pad)
          hiX = Math.min(hiX, d.w - reach - pad)
          loY = Math.max(loY, pad)
          hiY = Math.min(hiY, d.h - down - pad)
        }
        // a box can collapse only when the edge is longer than the sheet; sit at the pad then
        const fit = (v: number, lo: number, hi: number) => (hi < lo ? pad : Math.min(Math.max(v, lo), hi))
        next.x = fit(next.x, loX, hiX)
        next.y = fit(next.y, loY, hiY)
      }
      setRuler(next)
      savePresets({ ...presets, ruler: next })
    },
    [ruler, presets, savePresets, current],
  )

  /** Switching nibs swaps in that nib's own colour, width, and pressure curve. */
  const changePenType = useCallback(
    (t: PenType) => {
      const pens = { ...presets.pens, [penType]: { color: penColor, width: penWidth, pressureCurve: penPressureCurve } }
      savePresets({ ...presets, pens })
      setPenType(t)
      setPenColor(pens[t].color)
      setPenWidth(pens[t].width)
      setPenPressureCurve(pens[t].pressureCurve)
      // picking a pen from the palette hands the pen over: the reader asked for that pen, and
      // the tool in hand should be the one they chose
      setTool('pen')
      try {
        localStorage.setItem(PEN_KEY, t)
      } catch {
        /* private mode */
      }
    },
    [presets, penType, penColor, penWidth, penPressureCurve, savePresets],
  )

  /** Changing the pressure curve updates the current nib's preset. */
  const changePenPressureCurve = useCallback(
    (curve: PressureCurve) => {
      const pens = { ...presets.pens, [penType]: { color: penColor, width: penWidth, pressureCurve: curve } }
      savePresets({ ...presets, pens })
      setPenPressureCurve(curve)
      try {
        localStorage.setItem(PRESSURE_CURVE_KEY, curve)
      } catch {
        /* private mode */
      }
    },
    [presets, penType, penColor, penWidth, savePresets],
  )

  /* -------------------------------- keyboard ------------------------------- */
  useEffect(() => {
    const isTyping = (t: EventTarget | null) =>
      t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)

    const down = (e: KeyboardEvent) => {
      if (e.key === ' ' && !isTyping(e.target)) {
        setSpaceDown(true)
        e.preventDefault()
        return
      }
      if (isTyping(e.target)) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        redo()
        return
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selection.length) {
          e.preventDefault()
          deleteSelection()
        }
        return
      }
      if (mod && e.key.toLowerCase() === 'd') {
        if (selection.length) {
          e.preventDefault()
          duplicateSelection()
        }
        return
      }
      if (mod && e.key.toLowerCase() === 'c') {
        if (selection.length) {
          e.preventDefault()
          copySelection()
        }
        return
      }
      if (mod && e.key.toLowerCase() === 'x') {
        if (selection.length) {
          e.preventDefault()
          cutSelection()
        }
        return
      }
      if (mod && e.key.toLowerCase() === 'v') {
        if (clipboardCount) {
          e.preventDefault()
          pasteClipboard()
        }
        return
      }
      if (e.key === 'Escape') {
        if (focus) {
          setFocus(false)
          showToast('Focus mode off')
          return
        }
        setSelection([])
        return
      }
      if (!mod && e.key.toLowerCase() === 'f') {
        toggleFocus()
        return
      }
      if (!mod && ['1', '2', '3', '4', '5', '6', '7'].includes(e.key)) {
        pickTool((['pen', 'highlighter', 'eraser', 'select', 'shape', 'text', 'laser'] as Tool[])[Number(e.key) - 1])
        return
      }
      if (!mod && ['p', 'h', 'e', 's', 'v', 'a', 'l'].includes(e.key.toLowerCase())) {
        const map: Record<string, Tool> = {
          p: 'pen',
          h: 'highlighter',
          e: 'eraser',
          s: 'select',
          v: 'select',
          a: 'shape',
          l: 'laser',
        }
        pickTool(map[e.key.toLowerCase()])
        return
      }
      if (e.key.toLowerCase() === 't') {
        pickTool('text')
        return
      }
      if (!mod && e.key.toLowerCase() === 'r') {
        // the straight edge comes and goes like a physical one: laid down, then taken off again
        placeRuler({ kind: ruler.kind === 'off' ? 'ruler' : 'off' })
        return
      }
      if (!mod && (e.key === '[' || e.key === ']')) {
        // cycle the nibs without leaving the page: the picker is a shelf, not a menu
        const dir = e.key === ']' ? 1 : -1
        const next = NIB_ORDER[(NIB_ORDER.indexOf(penType) + dir + NIB_ORDER.length) % NIB_ORDER.length]
        if (next !== penType) changePenType(next)
        if (tool !== 'pen') pickTool('pen')
        showToast(`${NIB_PROFILES[next].label} nib`)
        return
      }
      if (e.key.toLowerCase() === 'n') {
        const wasAuto = readingRef.current.auto
        const on = !readingRef.current.night
        changeReading({ night: on })
        showToast(on ? `Night mode on${wasAuto ? ' — not following the system' : ''}` : `Night mode off${wasAuto ? ' — not following the system' : ''}`)
        return
      }
      if (e.key === '+' || e.key === '=') {
        zoomCenter(1.15)
        return
      }
      if (e.key === '-') {
        zoomCenter(0.87)
        return
      }
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        turnPage(-1)
        return
      }
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault()
        turnPage(1)
        return
      }
    }
    const up = (e: KeyboardEvent) => {
      if (e.key === ' ') setSpaceDown(false)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [
    undo,
    redo,
    deleteSelection,
    duplicateSelection,
    copySelection,
    cutSelection,
    pasteClipboard,
    clipboardCount,
    selection,
    goTo,
    zoomCenter,
    turnPage,
    changeReading,
    changePenType,
    penType,
    tool,
    showToast,
    pickTool,
    ruler,
    placeRuler,
    focus,
    toggleFocus,
  ])

  /* --------------------------------- export -------------------------------- */

  /** One page painted at twice its size: what an export writes out, a print lays on a sheet and a share hands over. */
  const pagePngBlob = useCallback(
    async (p: Page, m: NotebookMeta): Promise<Blob | null> => {
      const d = pageDims(p, m)
      // decode the page's pictures first: one that is still loading would export as its frame
      await ensurePictures(p.strokes)
      return exportPagePng(
        p.template,
        p.strokes,
        d.w,
        d.h,
        pdf,
        p.pdfPageIndex,
        2,
        p.color ?? m.color,
        p.pdfRotate ?? 0,
      )
    },
    [pdf],
  )

  /**
   * The whole notebook as one PDF: every page is *drawn* — the paper, the rules, the ink, the
   * words — and written out as PDF operators, so the handwriting is real geometry and the
   * typed words are real text. The file stays sharp at any zoom and can be searched; a
   * document's own page travels as an image, because that is what it is.
   */
  const notebookPdfBlob = useCallback(
    async (m: NotebookMeta, onProgress?: (done: number, total: number) => void): Promise<Blob> => {
      return notebookPdf(pagesRef.current, m, pdf, onProgress)
    },
    [pdf],
  )

  const exportPng = useCallback(async () => {
    const m = metaRef.current
    const p = pagesRef.current[current]
    if (!m || !p) return
    showToast('Exporting page…')
    const blob = await pagePngBlob(p, m)
    if (!blob) {
      showToast('Export failed')
      return
    }
    download(blob, `${fileStem(m.title)}-p${current + 1}.png`)
    showToast('Page exported as PNG')
  }, [current, pagePngBlob, showToast])

  const exportPdf = useCallback(async () => {
    const m = metaRef.current
    const total = pagesRef.current.length
    if (!m || !total) return
    showToast(`Exporting ${total} page${total > 1 ? 's' : ''} as PDF…`)
    try {
      const blob = await notebookPdfBlob(m, (done) => showToast(`Exporting PDF — page ${done + 1} of ${total}…`))
      download(blob, `${fileStem(m.title)}.pdf`)
      showToast(`Exported ${total} page${total > 1 ? 's' : ''} as PDF`)
    } catch (err) {
      console.error(err)
      showToast('Could not export this notebook as PDF')
    }
  }, [notebookPdfBlob, showToast])

  /**
   * Printing goes through a hidden frame beside the app: the pages are painted exactly as the
   * exports paint them, one to a sheet, and the frame is what the browser's print dialog is
   * given — nothing of the app's own furniture goes on the paper. The frame has to outlive this
   * call (the dialog reads it until it is done), so it is swept away when the dialog says so —
   * or, on a browser that never says, on a long timer.
   */
  const printPages = useCallback(
    async (indexes: number[]) => {
      const m = metaRef.current
      const all = pagesRef.current
      if (!m || !indexes.length) return
      showToast(indexes.length > 1 ? `Preparing ${indexes.length} pages to print…` : 'Preparing the page to print…')
      try {
        const urls: string[] = []
        for (const i of indexes) {
          const p = all[i]
          if (!p) continue
          const blob = await pagePngBlob(p, m)
          if (blob) urls.push(URL.createObjectURL(blob))
        }
        if (!urls.length) throw new Error('nothing to print')
        const title = m.title.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] ?? c)
        const frame = document.createElement('iframe')
        frame.className = 'print-frame'
        frame.setAttribute('aria-hidden', 'true')
        frame.title = 'Print'
        frame.srcdoc = `<!doctype html><html><head><title>${title}</title><style>
          @page { margin: 10mm; }
          html, body { margin: 0; }
          img { display: block; margin: 0 auto; max-width: 100%; max-height: 100vh; break-after: page; }
          img:last-child { break-after: auto; }
        </style></head><body>${urls.map((u) => `<img src="${u}" alt="">`).join('')}</body></html>`
        /** the dialog is done with the frame: take it and its images off the page again */
        const done = () => {
          frame.remove()
          for (const u of urls) URL.revokeObjectURL(u)
        }
        frame.onload = () => {
          const win = frame.contentWindow
          if (!win) return
          win.focus()
          win.print()
          // `afterprint` is the dialog putting the frame down; the wait is only so the pages are
          // not pulled out from under a reader who closes the dialog the moment it opens
          win.addEventListener('afterprint', () => window.setTimeout(done, 3000), { once: true })
        }
        document.body.appendChild(frame)
        window.setTimeout(done, 300_000)
      } catch (err) {
        console.error(err)
        showToast('Could not prepare the pages to print')
      }
    },
    [pagePngBlob, showToast],
  )

  const printPage = useCallback(() => void printPages([current]), [current, printPages])
  const printNotebook = useCallback(() => void printPages(pagesRef.current.map((_, i) => i)), [printPages])

  /**
   * Hand a file to the device's share sheet. Most desktops have none, and a browser without
   * `canShare` would throw rather than offer anything, so the file falls back to the downloads
   * folder with a word about it.
   */
  const shareFile = useCallback(
    async (blob: Blob | null, name: string, what: string) => {
      const m = metaRef.current
      if (!blob || !m) {
        showToast(`Could not prepare the ${what} to share`)
        return
      }
      try {
        const file = new File([blob], name, { type: blob.type })
        if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
          await navigator.share({ files: [file], title: m.title })
          return
        }
        // no share sheet on this device: the file lands in the downloads folder instead
        download(blob, name)
        showToast('Sharing is not available here — the file was saved instead')
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return // the reader closed the sheet
        console.error(err)
        showToast(`Could not share the ${what}`)
      }
    },
    [showToast],
  )

  const sharePng = useCallback(async () => {
    const m = metaRef.current
    const p = pagesRef.current[current]
    if (!m || !p) return
    showToast('Preparing the page to share…')
    await shareFile(await pagePngBlob(p, m), `${fileStem(m.title)}-p${current + 1}.png`, 'page')
  }, [current, pagePngBlob, shareFile, showToast])

  const sharePdf = useCallback(async () => {
    const m = metaRef.current
    if (!m) return
    showToast('Preparing the notebook to share…')
    try {
      await shareFile(await notebookPdfBlob(m), `${fileStem(m.title)}.pdf`, 'notebook')
    } catch (err) {
      console.error(err)
      showToast('Could not prepare the notebook to share')
    }
  }, [notebookPdfBlob, shareFile, showToast])

  /* ---------------------------------- misc --------------------------------- */

  const toggleGesture = useCallback(
    (k: keyof GestureSettings) => {
      setGestures((g) => {
        const next = { ...g, [k]: !g[k] }
        localStorage.setItem(GESTURE_KEY, JSON.stringify(next))
        return next
      })
    },
    [],
  )

  /** Changing the current nib's colour/width/pressureCurve leaves the other nibs alone. */
  const withPen = useCallback(
    (patch: Partial<{ color: string; width: number; pressureCurve: PressureCurve }>) => {
      const cur = presets.pens[penType]
      savePresets({ ...presets, pens: { ...presets.pens, [penType]: { ...cur, ...patch } } })
    },
    [presets, penType, savePresets],
  )

  /** The Shape tool's settings, kept between sessions like the pens. */
  const withShape = useCallback(
    (patch: Partial<{ kind: ShapeKind; color: string; width: number }>) => {
      setShape((cur) => {
        const next = { ...cur, ...patch }
        savePresets({ ...presets, shape: next })
        return next
      })
    },
    [presets, savePresets],
  )

  /** The Text tool's settings for the next box that is typed. */
  const withText = useCallback(
    (patch: Partial<{ font: TextFont; size: number; color: string }>) => {
      setTextStyle((cur) => {
        const next = { ...cur, ...patch }
        savePresets({ ...presets, text: next })
        return next
      })
    },
    [presets, savePresets],
  )

  /** The Laser pointer's settings: colour, fade time and tail. */
  const withLaser = useCallback(
    (patch: Partial<LaserSettings>) => {
      setLaser((cur) => {
        const next = { ...cur, ...patch }
        savePresets({ ...presets, laser: next })
        return next
      })
    },
    [presets, savePresets],
  )

  /** The stylus side button (pressed while hovering) swaps the eraser in and out. */
  const penButtonToggle = useCallback(() => {
    const cur = toolRef.current
    if (cur === 'eraser') {
      const back = penPrevToolRef.current
      setTool(back)
      showToast(back === 'highlighter' ? 'Pen button: highlighter' : 'Pen button: pen')
    } else {
      penPrevToolRef.current = cur
      setTool('eraser')
      showToast('Pen button: eraser')
    }
  }, [showToast])

  const setTitle = useCallback(
    (t: string) => {
      const m = metaRef.current
      if (!m) return
      setMeta({ ...m, title: t })
      scheduleMetaSave()
    },
    [scheduleMetaSave],
  )

  if (loading || !meta || !page) {
    return (
      <div className="loading-screen">
        <div className="spinner" />
        <p>Opening notebook…</p>
      </div>
    )
  }

  const curPaper = page.paper ?? notebookPaper(meta)

  /** The current page's paper controls, as the toolbar popover shows them. */
  const pageSetup = {
    size: curPaper.size,
    landscape: curPaper.landscape,
    color: page.color ?? meta.color ?? DEFAULT_PAPER_COLOR,
    template: page.template,
    isPdfPage: page.pdfPageIndex !== undefined,
  }

  /** One page of the spread: the left page, and the right one when a spread is open. */
  const pageEl = (p: Page, side: 'left' | 'right') => {
    const d = pageDims(p, meta)
    return (
      <div className="page-shadow" key={side}>
        <PageView
          page={p}
          pageW={d.w}
          pageH={d.h}
          color={p.color ?? meta.color}
          renderScale={renderScale}
          zoom={zoom}
          pan={pan}
          tool={tool}
          pen={{ color: penColor, width: penWidth, type: penType }}
          highlighter={{ color: hlColor, width: hlWidth }}
          shape={shape}
          text={textStyle}
          eraserSize={eraserSize}
          eraserMode={eraserMode}
          eraserHighlighterOnly={eraserHighlighterOnly}
          laser={laser}
          ruler={ruler}
          onRuler={placeRuler}
          pdf={pdf}
          selection={selection}
          gestures={gestures}
          fingerDraws={fingerDraws}
          spaceDown={spaceDown}
          onSelectionChange={setSelection}
          onCommit={commitInk}
          onTransformStrokes={transformStrokes}
          onGestureFeedback={showToast}
          onPanMove={onPanMove}
          onPinchStart={onPinchStart}
          onPinchMove={onPinchMove}
          onPinchEnd={onPinchEnd}
          onScrollMove={onScrollMove}
          onScrollEnd={onScrollEnd}
          prefetchPdf={prefetchPdf}
          onUndo={undo}
          onRedo={redo}
          onPenButtonPress={penButtonToggle}
        />
      </div>
    )
  }

  return (
    <div
      className={
        'notebook' +
        (reading.hand === 'left' ? ' hand-left' : '') +
        (showPages ? ' pages-open' : '') +
        (focus ? ' focus' : '')
      }
    >
      <Toolbar
        title={meta.title}
        onTitleChange={setTitle}
        onBack={leave}
        saveState={saveState}
        savedAt={savedAt}
        onRetrySave={retrySaveNow}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        onUndo={undo}
        onRedo={redo}
        zoom={zoom}
        onZoomIn={() => zoomCenter(1.15)}
        onZoomOut={() => zoomCenter(0.87)}
        onFit={fit}
        onFillScreen={fillScreen}
        pageIndex={current}
        pageCount={pages.length}
        pagesOpen={showPages}
        onTogglePages={() => setShowPages((v) => !v)}
        onExport={() => void exportPng()}
        onExportPdf={() => void exportPdf()}
        onPrintPage={printPage}
        onPrintNotebook={printNotebook}
        onSharePage={() => void sharePng()}
        onSharePdf={() => void sharePdf()}
        focus={focus}
        onToggleFocus={toggleFocus}
        onInsertImage={(f) => void insertImage(f)}
        fingerDraws={fingerDraws}
        onToggleFinger={() => setFingerDraws((v) => !v)}
        gestures={gestures}
        onToggleGesture={toggleGesture}
        tool={tool}
        onTool={pickTool}
        penColor={penColor}
        onPenColor={(c) => {
          setPenColor(c)
          withPen({ color: c })
        }}
        penWidth={penWidth}
        onPenWidth={(w) => {
          setPenWidth(w)
          withPen({ width: w })
        }}
        penType={penType}
        onPenType={changePenType}
        penPressureCurve={penPressureCurve}
        onPenPressureCurve={changePenPressureCurve}
        hlColor={hlColor}
        onHlColor={(c) => {
          setHlColor(c)
          savePresets({ ...presets, hl: { ...presets.hl, color: c } })
        }}
        hlWidth={hlWidth}
        onHlWidth={(w) => {
          setHlWidth(w)
          savePresets({ ...presets, hl: { ...presets.hl, width: w } })
        }}
        shape={shape}
        onShape={withShape}
        text={textStyle}
        onText={withText}
        eraserSize={eraserSize}
        onEraserSize={(sz) => {
          setEraserSize(sz)
          savePresets({ ...presets, eraserSize: sz })
        }}
        eraserMode={eraserMode}
        onEraserMode={(m) => {
          setEraserMode(m)
          savePresets({ ...presets, eraserMode: m })
        }}
        eraserHighlighterOnly={eraserHighlighterOnly}
        onEraserHighlighterOnly={(on) => {
          setEraserHighlighterOnly(on)
          savePresets({ ...presets, eraserHighlighterOnly: on })
        }}
        ruler={ruler}
        onRuler={placeRuler}
        selectionCount={selection.length}
        onDeleteSelection={deleteSelection}
        onDuplicateSelection={duplicateSelection}
        onCopySelection={copySelection}
        onCutSelection={cutSelection}
        onPaste={pasteClipboard}
        clipboardCount={clipboardCount}
        outline={outline}
        onOutlineJump={jumpToPdfPage}
        reading={reading}
        onReading={changeReading}
        onSpread={toggleSpread}
        hasPdf={!!pdf}
        pageSetup={pageSetup}
        onPageSetup={applyPageSetup}
        laser={laser}
        onLaser={withLaser}
      />

      <div
        className="stage"
        ref={containerRef}
        onDragOver={(e) => {
          // a file dropped anywhere would otherwise be opened by the browser and the notebook
          // navigated away from, so the drop is claimed as soon as it carries files
          if ([...e.dataTransfer.types].includes('Files')) e.preventDefault()
        }}
        onDrop={(e) => {
          e.preventDefault()
          const file = e.dataTransfer.files?.[0]
          if (file) void insertImage(file)
        }}
      >
        <div
          className={'page-transform' + (reading.night ? ' night' : '')}
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, transformOrigin: '0 0' }}
        >
          <div className={'spread' + (pageRight ? ' two' : '')}>
            {pageEl(page, 'left')}
            {pageRight && pageEl(pageRight, 'right')}
          </div>
        </div>

          <div className="page-nav">
            <button className="nav-btn" onClick={() => turnPage(-1)} disabled={current === 0} title="Previous page (←)">
              ‹
            </button>
            <span className="page-label">
              {spreadRight !== null ? `${spreadLeft + 1}–${spreadRight + 1}` : spreadLeft + 1} / {pages.length}
            </span>
            <button className="nav-btn" onClick={() => turnPage(1)} disabled={current >= pages.length - 1} title="Next page (→)">
              ›
            </button>
            <button className="nav-btn add" onClick={addPage} title="Add page">
              +
            </button>
          </div>

          {focus && (
            <button className="focus-exit" onClick={toggleFocus} title="Leave focus mode (Esc)">
              Show the tools
            </button>
          )}
        </div>

      {showPages && (
        <ThumbsPanel
          pages={pages}
          current={spreadLeft}
          alsoCurrent={spreadRight}
          pageW={meta.pageW}
          pageH={meta.pageH}
          defaultColor={meta.color ?? DEFAULT_PAPER_COLOR}
          pdf={pdf}
          onSelect={goTo}
          onAdd={addPage}
          onDelete={removePage}
          onMove={movePage}
          onRotate={rotatePage}
          onDuplicate={duplicatePage}
          onClose={() => setShowPages(false)}
        />
      )}

      {toast && <div className="toast">{toast.msg}</div>}
    </div>
  )
}
