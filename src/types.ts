export type Tool = 'pen' | 'highlighter' | 'eraser' | 'select' | 'text' | 'shape' | 'laser'

/**
 * How the eraser takes ink off. `stroke` is the classic rubber: whatever it touches leaves the
 * page whole. `partial` is the pixel eraser: the swipe cuts the strokes it crosses where it
 * crossed them, and the pieces stay.
 */
export type EraserMode = 'stroke' | 'partial'

/** The straight edge a reader can lay on the page: none, a ruler, or a protractor. */
export type RulerKind = 'off' | 'ruler' | 'protractor'

/**
 * The ruler / protractor: a physical straight edge lying on the page. Its placement is
 * remembered from one session to the next — that is what a physical ruler does on a desk —
 * but it is never *left* in hand: a reload starts with the edge off the page, so a fresh
 * session can never be held up by a ruler the reader forgot about.
 */
export interface RulerSettings {
  kind: RulerKind
  /** the edge's origin in page units: the ruler's left end, the protractor's centre */
  x: number
  y: number
  /** rotation in radians; 0 lies level along the page's x axis */
  angle: number
  /** ticks in millimetres, or in inches and sixteenths */
  imperial: boolean
}

/**
 * Laser pointer settings: the glowing trail it leaves, how long it takes to fade, and the
 * bright tail that drags behind the tip. Settings are remembered across sessions like the
 * pens' — the laser is a presentation tool, and it should feel the same next time.
 */
export interface LaserSettings {
  /** one of `LASER_COLORS` */
  color: string
  /** seconds a mark takes to fade away */
  fade: number
  /** seconds of path the bright tail behind the tip holds */
  tail: number
  /** the tail's thickness, in page units */
  tailWidth: number
}

/**
 * What the editor is doing with the reader's work. `saved` means every change is on this
 * device; `error` means the last write failed and is being retried (the indicator offers a
 * manual retry, and the change stays queued until it lands).
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'error'

/** Reading and handedness preferences, remembered across sessions. */
export interface ReadingSettings {
  /** Invert the page — dark paper, light ink — for reading at night. */
  night: boolean
  /**
   * Night mode follows this device's dark setting instead of staying where it was left: turning
   * it on takes the device's answer at once and every later change with it, and a manual
   * `night` choice — the switch or `N` — turns the link off again.
   */
  auto: boolean
  /** Two pages side by side, the way a book falls open. */
  spread: boolean
  /** Mirror the rail and the toolbar rows for a left-handed writer. */
  hand: 'right' | 'left'
  /** App chrome theme: light, dark, or follow system. */
  theme: 'light' | 'dark' | 'system'
  /** Accent colour theme for the app chrome. */
  accent?: string
  /** Paper texture overlay for the writing surface. */
  paperTexture?: string
  /** UI density setting. */
  density?: 'compact' | 'cozy' | 'spacious'
}

/**
 * Pen profiles. `ballpoint` is the plain crisp pen; the others change how the nib lays ink
 * down. What each one does — its size, its answer to pressure and speed, and the ink it
 * leaves — is described in one place, `NIB_PROFILES` in ink/nib.ts, which the renderer, the
 * toolbar and the input code all read.
 */
export type PenType =
  | 'ballpoint'
  | 'fineliner'
  | 'gel'
  | 'fountain'
  | 'calligraphy'
  | 'marker'
  | 'brush'
  | 'pencil'

export interface Point {
  x: number
  y: number
  /** width factor (0.35..1.6), combining stylus pressure and stroke velocity */
  w: number
}

/** Shapes the Shape tool can lay down (see `ink/shapes.ts`). */
export type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse' | 'triangle'

/** The families typed text can be set in (system stacks, see `ink/text.ts`). */
export type TextFont = 'sans' | 'serif' | 'mono'

/**
 * A typed text box. The stroke it hangs off carries the geometry: `points[0]` is the left
 * end of the first line's baseline, `points[1]` is that same baseline a measured text-width
 * to the right — so the pair encodes both the angle the box was rotated to and, through
 * `width` (the font size), how big it is. Everything that already moves, resizes, rotates,
 * copies or erases strokes therefore moves, resizes, rotates, copies and erases text.
 */
export interface TextRun {
  content: string
  font: TextFont
}

/**
 * A picture placed on the page. The bitmap itself is not here — it lives in the `images` store
 * under `fileId` — and the stroke's own points carry where it is drawn: `points[0]` is the
 * picture's top-left corner, `points[1]` its top-right and `points[2]` its bottom-left (see
 * `ink/image.ts`). Everything that moves, resizes, rotates, copies or erases a stroke
 * therefore moves, resizes, rotates, copies and erases a picture.
 */
export interface PictureRun {
  /** key into the database's `images` store */
  fileId: string
  /** the bitmap's own pixel size, which is what "original size" means for it */
  naturalW: number
  naturalH: number
}

export interface Stroke {
  id: string
  tool: 'pen' | 'highlighter'
  color: string
  /** base width in page units (the font size, for a text box) */
  width: number
  points: Point[]
  /** pen profile; absent means ballpoint (strokes written before pen types existed) */
  pen?: PenType
  /** the shapes laid down by the Shape tool, kept so a shape can be told from ink */
  shape?: ShapeKind
  /** a typed text box; when present the stroke is drawn as text, not as a line of ink */
  text?: TextRun
  /** a picture; when present the stroke is drawn as that picture, not as a line of ink */
  picture?: PictureRun
  /** true if points were generated from PenPath (already smooth, skip re-smoothing) */
  fromPenPath?: boolean
}

export type TemplateId = 'blank' | 'lined' | 'grid' | 'dotted' | 'cornell' | 'staves' | 'weekly' | 'isometric'

/** Paper sizes a page can be set up with (dimensions live in `paper.ts`). */
export type PaperSizeId = 'a6' | 'a5' | 'a4' | 'a3' | 'b5' | 'letter' | 'legal' | 'tabloid'

/** A sheet of paper: one of the size presets, held portrait or landscape. */
export interface PaperSetup {
  size: PaperSizeId
  landscape: boolean
}

export interface Page {
  id: string
  notebookId: string
  template: TemplateId
  strokes: Stroke[]
  /** 0-based page index inside the imported PDF */
  pdfPageIndex?: number
  /**
   * The PDF page turned in the rail, in degrees clockwise. The sheet's own sides swap with it
   * (a page taller than wide becomes wider than tall) and the ink turns with the paper, so the
   * reader who annotates a sideways scan keeps what they wrote on it.
   */
  pdfRotate?: number
  /** the paper this one page was set up with, when it differs from the notebook's default */
  paper?: PaperSetup
  /** paper colour for this page, when it differs from the notebook's default */
  color?: string
}

export interface NotebookMeta {
  id: string
  title: string
  /** key into COVERS */
  cover: string
  createdAt: number
  updatedAt: number
  pageIds: string[]
  pageW: number
  pageH: number
  /** the paper a new page starts from (absent on notebooks created before paper sizes) */
  paper?: PaperSetup
  /** the default paper colour for pages that do not carry their own */
  color?: string
  pdfFileId?: string
  pdfName?: string
  /** pinned to the front of the library */
  starred?: boolean
  /** when the notebook was moved to the trash; absent while it is in the library */
  deletedAt?: number
}

export interface PdfFileRecord {
  id: string
  notebookId: string
  name: string
  data: ArrayBuffer
}

/** A stored picture: the bytes behind one `PictureRun`, keyed by its `fileId`. */
export interface ImageFileRecord {
  id: string
  notebookId: string
  name: string
  /** the picture's MIME type, as the browser gave it on the way in */
  mime: string
  data: ArrayBuffer
}

/** Undoable operations on notebook content. */
/** Pen path builder type: Simple / Curved / Modeled */
export type PenPathBuilderType = 'simple' | 'curved' | 'modeled';

/** Brush style: Marker (highlighter) / Solid / Textured */
export type BrushStyle = 'marker' | 'solid' | 'textured';

/** Pressure curve type */
export type PressureCurve = 'const' | 'linear' | 'sqrt' | 'cbrt' | 'pow2' | 'pow3';

/** Pen event types for builder state machine */
export type PenEvent =
  | { type: 'down'; element: Element }
  | { type: 'move'; element: Element }
  | { type: 'up'; element: Element }
  | { type: 'cancel' };

/** A single input element: position + pressure + timestamp */
export interface Element {
  x: number;
  y: number;
  pressure: number;
  timestamp: number;
}

/** Segment types for pen path */
export type Segment =
  | { type: 'line'; end: Element }
  | { type: 'quad'; ctrl: Element; end: Element }
  | { type: 'cubic'; ctrl1: Element; ctrl2: Element; end: Element };

/** Complete pen path: start element + segments */
export interface PenPath {
  start: Element;
  segments: Segment[];
}

/** Textured brush dot distribution */
export type TexturedDotsDistribution = 'uniform' | 'normal' | 'exponential' | 'reverseExponential';

/** Textured brush options */
export interface TexturedOptions {
  density: number;
  distribution: TexturedDotsDistribution;
  seed?: number;
  dotRadii: { x: number; y: number };
  strokeWidthWeight: number;
}

/** Smooth builder options */
export interface SmoothOptions {
  pressureCurve: PressureCurve;
  strokeWidth: number;
  taper: boolean;
  taperRatio: number;
  taperFloor: number;
}

/** Brush configuration */
export interface BrushConfig {
  builderType: PenPathBuilderType;
  style: BrushStyle;
  markerOptions: SmoothOptions;
  solidOptions: SmoothOptions;
  texturedOptions: TexturedOptions;
}

export type InkOp =
  | { kind: 'addStroke'; pageId: string; stroke: Stroke }
  | { kind: 'addStrokes'; pageId: string; strokes: Stroke[] }
  | { kind: 'removeStrokes'; pageId: string; entries: { stroke: Stroke; index: number }[] }
  | { kind: 'moveStrokes'; pageId: string; ids: string[]; dx: number; dy: number }
  | { kind: 'addPage'; page: Page; index: number }
  | { kind: 'deletePage'; page: Page; index: number }
  | { kind: 'movePage'; pageId: string; from: number; to: number }
  /**
   * A PDF page turned a quarter in the rail: the sheet drops its sides and the page's ink turns
   * with it, so both sides of the op carry the strokes as they stood before and after the turn.
   */
  | { kind: 'turnPage'; pageId: string; from: number; to: number; before: Stroke[]; after: Stroke[] }
  /** Strokes reshaped in place (resize/rotate): `before` and `after` carry the same ids. */
  | { kind: 'replaceStrokes'; pageId: string; before: Stroke[]; after: Stroke[] }
  /**
   * Strokes the partial eraser cut: the originals leave the page and the pieces take their
   * places. Each side carries the index it sat at, so undo puts every stroke back where it was.
   */
  | {
      kind: 'cutStrokes'
      pageId: string
      before: { stroke: Stroke; index: number }[]
      after: { stroke: Stroke; index: number }[]
    }
