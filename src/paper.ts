import type { Page, PaperSetup, PaperSizeId } from './types'

/**
 * Paper for pages: the size presets a notebook (or a single page) can be set up with, the
 * colour palette, and the helpers every renderer shares — page geometry is always asked for
 * through `pageDims`, so a page with its own paper and a page following the notebook's
 * default are laid out, exported and thumbnailed consistently.
 */

export interface PaperSize {
  id: PaperSizeId
  label: string
  hint: string
  /** portrait width and height in page units (96 dpi) */
  w: number
  h: number
}

export const PAPER_SIZES: PaperSize[] = [
  { id: 'a6', label: 'A6', hint: '105 × 148 mm — index card', w: 397, h: 559 },
  { id: 'a5', label: 'A5', hint: '148 × 210 mm — journal', w: 559, h: 794 },
  { id: 'a4', label: 'A4', hint: '210 × 297 mm — everyday paper', w: 794, h: 1123 },
  { id: 'a3', label: 'A3', hint: '297 × 420 mm — large pad', w: 1123, h: 1587 },
  { id: 'b5', label: 'B5', hint: '176 × 250 mm', w: 665, h: 945 },
  { id: 'letter', label: 'Letter', hint: '8.5 × 11 in', w: 816, h: 1056 },
  { id: 'legal', label: 'Legal', hint: '8.5 × 14 in — longprint', w: 816, h: 1344 },
  { id: 'tabloid', label: 'Tabloid', hint: '11 × 17 in — poster', w: 1056, h: 1632 },
]

/** The paper a fresh notebook starts from. A4 portrait, the same geometry as before presets. */
export const DEFAULT_PAPER: PaperSetup = { size: 'a4', landscape: false }

export function paperDims(paper: PaperSetup): { w: number; h: number } {
  const s = PAPER_SIZES.find((p) => p.id === paper.size) ?? PAPER_SIZES[2]
  return paper.landscape ? { w: s.h, h: s.w } : { w: s.w, h: s.h }
}

/**
 * The size a page draws at: its own paper when it has one, otherwise the notebook's default
 * geometry (`meta.pageW/pageH`) — which is what imported PDF pages follow, so a PDF keeps
 * the document's own page shape. A PDF page turned a quarter in the rail drops its sides:
 * that is what the reader sees, and it is the sheet every renderer has to draw.
 */
export function pageDims(
  page: Pick<Page, 'paper' | 'pdfRotate'>,
  meta: { pageW: number; pageH: number },
): { w: number; h: number } {
  if (page.paper) return paperDims(page.paper)
  const turn = (((page.pdfRotate ?? 0) % 360) + 360) % 360
  return turn === 90 || turn === 270 ? { w: meta.pageH, h: meta.pageW } : { w: meta.pageW, h: meta.pageH }
}

/** The notebook's default paper: the setting when present, else the preset closest to its geometry. */
export function notebookPaper(meta: { pageW: number; pageH: number; paper?: PaperSetup }): PaperSetup {
  return meta.paper ?? matchPaper(meta.pageW, meta.pageH)
}

/** The preset (and orientation) whose dimensions come closest to these — for preselecting UI. */
export function matchPaper(w: number, h: number): PaperSetup {
  let best: PaperSetup = DEFAULT_PAPER
  let bestScore = Infinity
  for (const s of PAPER_SIZES) {
    for (const landscape of [false, true]) {
      const d = landscape ? { w: s.h, h: s.w } : { w: s.w, h: s.h }
      const score = Math.abs(d.w - w) + Math.abs(d.h - h)
      if (score < bestScore) {
        bestScore = score
        best = { size: s.id, landscape }
      }
    }
  }
  return best
}

export interface PaperColor {
  id: string
  label: string
  value: string
}

/** The paper palette: everyday whites, a few tints, and two dark papers for light ink. */
export const PAPER_COLORS: PaperColor[] = [
  { id: 'ivory', label: 'Ivory', value: '#fbfaf6' },
  { id: 'white', label: 'White', value: '#ffffff' },
  { id: 'cream', label: 'Cream', value: '#fdf4dd' },
  { id: 'yellow', label: 'Legal yellow', value: '#fdf3c5' },
  { id: 'mint', label: 'Mint', value: '#e9f4ec' },
  { id: 'sky', label: 'Sky', value: '#e8f0fb' },
  { id: 'rose', label: 'Rose', value: '#fbeef0' },
  { id: 'kraft', label: 'Kraft', value: '#e7dcc7' },
  { id: 'slate', label: 'Slate', value: '#3a4150' },
  { id: 'charcoal', label: 'Charcoal', value: '#23272e' },
]

export const DEFAULT_PAPER_COLOR = PAPER_COLORS[0].value

/** True when a template drawn on this colour needs light lines instead of dark ones. */
export function isDarkPaper(color: string): boolean {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())
  if (!m) return false
  const s = m[1]
  const hex = s.length === 3 ? s.split('').map((c) => c + c).join('') : s
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5
}
