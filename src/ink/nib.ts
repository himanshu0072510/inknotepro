import type { PenType } from '../types'
import { PressureCurve, applyPressureCurve } from './pressure'

/**
 * One nib, described in one place: what it is called, how far the size control reaches for
 * it, how pressure and speed shape its line, and what the ink it leaves behind looks like.
 *
 * `render.ts` paints from this, the toolbar labels the picker from it, and `PageView` turns
 * stylus pressure and stroke velocity into a width through `nibWidthFactor` — so the feel of
 * a pen is defined once instead of being spread over the renderer, the toolbar and the input
 * code. Adding a nib means adding a line here.
 */
export interface NibInk {
  /** opacity of the body of the line */
  alpha: number
  /** a faint wet edge: the same line again, blurred, drawn over the body */
  bleed?: { blur: number; alpha: number }
  /** a soft halo under a solid core, the way a brush soaks into paper */
  halo?: { blur: number; alpha: number }
  /** graphite speckle over the ink, clipped to the line */
  grain?: number
  /** textured brush options (for textured brush style) */
  textured?: {
    density: number
    distribution: 'uniform' | 'normal' | 'exponential' | 'reverseExponential'
    seed?: number
  }
}

export interface NibProfile {
  id: PenType
  label: string
  hint: string
  /** multiplier on the size control, so one size reads the same on every nib */
  scale: number
  /** how much stylus pressure widens the line (0 = it does not care) */
  pressure: number
  /** how much a fast flick narrows the line (0 = even, whatever the speed) */
  speed: number
  /** pressure curve: maps pressure (0..1) to width multiplier */
  curve: PressureCurve
  /** a chisel tip narrows with the direction of travel, and stops caring about speed */
  chisel?: { angle: number; contrast: number }
  /** how far the ends thin out: `ratio` of the stroke, `floor` left at the tip */
  taper: [ratio: number, floor: number] | null
  ink: NibInk
  /** builder type for stroke smoothing (default: curved) */
  builderType?: 'simple' | 'curved' | 'modeled'
  /** brush style (default: solid) */
  brushStyle?: 'marker' | 'solid' | 'textured'
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

/**
 * The picker's order: the everyday, precise nibs first — they are what most writing is done
 * with — then the expressive ones, and the graphite last because it is a pencil, not a pen.
 */
export const NIB_ORDER: PenType[] = [
  'ballpoint',
  'fineliner',
  'gel',
  'fountain',
  'calligraphy',
  'marker',
  'brush',
  'pencil',
]

export const NIB_PROFILES: Record<PenType, NibProfile> = {
  ballpoint: {
    id: 'ballpoint',
    label: 'Ballpoint',
    hint: 'Even, crisp line — the everyday pen',
    scale: 1,
    pressure: 0.3,
    speed: 0.25,
    curve: PressureCurve.Linear,
    taper: null,
    ink: { alpha: 1 },
    builderType: 'curved',
    brushStyle: 'solid',
  },
  fineliner: {
    id: 'fineliner',
    label: 'Fineliner',
    hint: 'Fine technical line, the same weight however hard you press',
    scale: 0.62,
    pressure: 0.12,
    speed: 0,
    curve: PressureCurve.Const,
    taper: null,
    ink: { alpha: 1 },
    builderType: 'curved',
    brushStyle: 'solid',
  },
  gel: {
    id: 'gel',
    label: 'Gel',
    hint: 'Smooth saturated ink with a wet edge',
    scale: 1.12,
    pressure: 0.45,
    speed: 0.3,
    curve: PressureCurve.Sqrt,
    taper: null,
    ink: { alpha: 0.98, bleed: { blur: 0.5, alpha: 0.14 } },
    builderType: 'curved',
    brushStyle: 'solid',
  },
  fountain: {
    id: 'fountain',
    label: 'Fountain',
    hint: 'Pressure-sensitive nib with tapered ends',
    scale: 1.15,
    pressure: 1,
    speed: 0.5,
    curve: PressureCurve.Sqrt,
    taper: [0.14, 0.45],
    ink: { alpha: 0.95, bleed: { blur: 0.7, alpha: 0.22 } },
    builderType: 'curved',
    brushStyle: 'solid',
  },
  calligraphy: {
    id: 'calligraphy',
    label: 'Calligraphy',
    hint: 'Chisel tip: the line swells across the stroke and thins along it',
    scale: 1.5,
    pressure: 0.15,
    speed: 0,
    curve: PressureCurve.Linear,
    // a chisel held at 35°: strokes across the tip are wide, strokes along it are hairlines
    chisel: { angle: -0.61, contrast: 0.72 },
    taper: null,
    ink: { alpha: 1 },
    builderType: 'curved',
    brushStyle: 'solid',
  },
  marker: {
    id: 'marker',
    label: 'Marker',
    hint: 'Broad felt tip with a soft, even edge',
    scale: 2,
    pressure: 0.3,
    speed: 0.15,
    curve: PressureCurve.Const,
    taper: null,
    ink: { alpha: 0.88, bleed: { blur: 0.8, alpha: 0.18 } },
    builderType: 'curved',
    brushStyle: 'marker',
  },
  brush: {
    id: 'brush',
    label: 'Brush',
    hint: 'Wide, soft brush with a fast taper',
    scale: 1.9,
    pressure: 0.9,
    speed: 1,
    curve: PressureCurve.Cbrt,
    taper: [0.22, 0.28],
    ink: { alpha: 1, halo: { blur: 1.4, alpha: 0.4 } },
    builderType: 'curved',
    brushStyle: 'solid',
  },
  pencil: {
    id: 'pencil',
    label: 'Pencil',
    hint: 'Graphite with a light grain',
    scale: 1,
    pressure: 0.75,
    speed: 0.45,
    curve: PressureCurve.Sqrt,
    taper: null,
    ink: { alpha: 0.9, grain: 0.3 },
    builderType: 'curved',
    brushStyle: 'textured',
  },
}

export const NIB_PROFILE_LIST: NibProfile[] = NIB_ORDER.map((id) => NIB_PROFILES[id])

/** Width multipliers, kept as a plain map for the geometry helpers. */
export const PEN_WIDTH_SCALE: Record<PenType, number> = NIB_ORDER.reduce(
  (acc, id) => {
    acc[id] = NIB_PROFILES[id].scale
    return acc
  },
  {} as Record<PenType, number>,
)

/** How far pressure and speed reach from the neutral width, at their extremes. */
const PRESSURE_REACH = 0.55
const SPEED_REACH = 0.5

/**
 * The width factor (0.35..1.6) for one sample. `pressure` is the stylus's own pressure —
 * 0..1, with 0.5 the neutral reading of a mouse or a finger without a pressure sensor — and
 * `speed` is the smoothed speed in CSS px per ms. Every nib answers in its own way: a
 * fineliner keeps its weight however hard it is pressed, a fountain nib swells under the
 * tip and thins out on a flick. That difference is what makes the picker read as eight pens
 * instead of one pen with eight icons.
 */
export function nibWidthFactor(type: PenType, pressure: number, speed: number): number {
  const n = NIB_PROFILES[type]
  // Apply pressure curve: maps pressure (0..1) to width multiplier
  const pressureMultiplier = applyPressureCurve(n.curve, 1, pressure)
  // Signed response: -1 at lightest touch, +1 at heaviest (relative to neutral 0.5)
  const neutralMultiplier = applyPressureCurve(n.curve, 1, 0.5)
  const pr = neutralMultiplier > 1e-6 ? (pressureMultiplier - neutralMultiplier) / neutralMultiplier : 0
  const p = 1 + n.pressure * pr * PRESSURE_REACH
  const v = 1 - n.speed * clamp01(speed / 1.5) * SPEED_REACH
  const w = p * v
  return w < 0.35 ? 0.35 : w > 1.6 ? 1.6 : w
}