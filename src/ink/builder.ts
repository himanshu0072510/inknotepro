/**
 * Pen path builder types and factory, ported from rnote's PenPathBuilderType.
 * Three builder modes: Simple (direct lines), Curved (Catmull-Rom splines),
 * Modeled (Kalman filter-based stroke prediction).
 */

import type { PenPathBuilder, PenEvent, BuilderResult, Element, PenPath, Segment } from './penpath';
import { PressureCurve } from './pressure';

/**
 * Builder type enum, matching rnote's PenPathBuilderType.
 * Serializable for settings persistence.
 * Using string values for consistency with types.ts union type.
 */
export enum PenPathBuilderType {
  /** Direct line segments between points (baseline, no smoothing) */
  Simple = 'simple',
  /** Catmull-Rom spline interpolation → cubic beziers (smooth curves) */
  Curved = 'curved',
  /** Kalman filter-based stroke modeling with prediction (best quality) */
  Modeled = 'modeled',
}

/**
 * Get human-readable label for a builder type.
 */
export function builderTypeLabel(type: PenPathBuilderType): string {
  switch (type) {
    case PenPathBuilderType.Simple:
      return 'Simple';
    case PenPathBuilderType.Curved:
      return 'Curved (Catmull-Rom)';
    case PenPathBuilderType.Modeled:
      return 'Modeled (Prediction)';
  }
}

/**
 * Get description of a builder type.
 */
export function builderTypeDescription(type: PenPathBuilderType): string {
  switch (type) {
    case PenPathBuilderType.Simple:
      return 'Direct lines, no smoothing — fastest, most faithful to input';
    case PenPathBuilderType.Curved:
      return 'Smooth Catmull-Rom splines — natural curves, no prediction';
    case PenPathBuilderType.Modeled:
      return 'Kalman filter stroke modeler — real-time prediction, best quality';
  }
}

/**
 * Configuration for the stroke modeler (Modeled builder).
 * Ported from rnote's ModelerParams.
 */
export interface ModelerParams {
  /** Input sampling rate in Hz (default: 120) */
  samplingRate: number;
  /** Distance threshold to consider stroke stopped (default: 0.5) */
  stoppingDistance: number;
  /** Maximum iterations for the modeler (default: 10) */
  maxIterations: number;
}

/** Default modeler parameters matching rnote */
export const DEFAULT_MODELER_PARAMS: ModelerParams = {
  samplingRate: 120,
  stoppingDistance: 0.5,
  maxIterations: 10,
};

/**
 * Brush style enum, matching rnote's BrushStyle.
 */
export enum BrushStyle {
  /** Highlighter-style: renders underneath other strokes */
  Marker = 'marker',
  /** Standard solid ink stroke */
  Solid = 'solid',
  /** Textured brush with procedural dots */
  Textured = 'textured',
}

/**
 * Get human-readable label for a brush style.
 */
export function brushStyleLabel(style: BrushStyle): string {
  switch (style) {
    case BrushStyle.Marker:
      return 'Marker (Highlighter)';
    case BrushStyle.Solid:
      return 'Solid';
    case BrushStyle.Textured:
      return 'Textured';
  }
}

/**
 * Dot distribution types for textured brush, ported from rnote.
 * Must be declared before TexturedOptions uses it.
 */
export enum TexturedDotsDistribution {
  /** Uniform random distribution */
  Uniform = 'uniform',
  /** Gaussian (normal) distribution centered on stroke */
  Normal = 'normal',
  /** Exponential from outline toward center */
  Exponential = 'exponential',
  /** Reverse exponential from center toward outline */
  ReverseExponential = 'reverseExponential',
}

/**
 * Textured brush options, ported from rnote's TexturedOptions.
 */
export interface TexturedOptions {
  /** Dot density multiplier (default: 1.0) */
  density: number;
  /** Dot distribution type (default: 'normal') */
  distribution: TexturedDotsDistribution;
  /** Random seed for reproducibility (optional) */
  seed?: number;
  /** Base dot radii (default: {x: 1.2, y: 0.3}) */
  dotRadii: { x: number; y: number };
  /** How much stroke width affects dot radii (default: 0.1) */
  strokeWidthWeight: number;
}

/** Default textured options matching rnote */
export const DEFAULT_TEXTURED_OPTIONS: TexturedOptions = {
  density: 1.0,
  distribution: TexturedDotsDistribution.Normal,
  seed: undefined,
  dotRadii: { x: 1.2, y: 0.3 },
  strokeWidthWeight: 0.1,
};

/**
 * Smooth builder options (for Simple/Curved builders), ported from rnote's SmoothOptions.
 */
export interface SmoothOptions {
  /** Pressure curve to apply */
  pressureCurve: PressureCurve;
  /** Base stroke width */
  strokeWidth: number;
  /** Whether to taper stroke ends (default: true) */
  taper: boolean;
  /** Taper ratio (fraction of stroke length, default: 0.12) */
  taperRatio: number;
  /** Taper floor (width at tip, default: 0.45) */
  taperFloor: number;
}

/** Default smooth options */
export const DEFAULT_SMOOTH_OPTIONS: SmoothOptions = {
  pressureCurve: PressureCurve.Linear,
  strokeWidth: 2.0,
  taper: true,
  taperRatio: 0.12,
  taperFloor: 0.45,
};

/**
 * Marker options (highlighter style), ported from rnote's MarkerOptions.
 * Uses Constant pressure curve by default.
 */
export interface MarkerOptions extends SmoothOptions {}

/** Default marker options matching rnote */
export const DEFAULT_MARKER_OPTIONS: MarkerOptions = {
  pressureCurve: PressureCurve.Const,
  strokeWidth: 12.0,
  taper: false,
  taperRatio: 0.12,
  taperFloor: 0.45,
};

/**
 * Solid pen options, ported from rnote's SolidOptions.
 * Uses default smooth options.
 */
export interface SolidOptions extends SmoothOptions {}

/** Default solid options */
export const DEFAULT_SOLID_OPTIONS: SolidOptions = {
  ...DEFAULT_SMOOTH_OPTIONS,
};

/**
 * Complete brush configuration, matching rnote's BrushConfig.
 */
export interface BrushConfig {
  /** Builder type: Simple / Curved / Modeled */
  builderType: PenPathBuilderType;
  /** Brush style: Marker / Solid / Textured */
  style: BrushStyle;
  /** Options for marker style */
  markerOptions: MarkerOptions;
  /** Options for solid style */
  solidOptions: SolidOptions;
  /** Options for textured style */
  texturedOptions: TexturedOptions;
}

/** Default brush config matching rnote */
export const DEFAULT_BRUSH_CONFIG: BrushConfig = {
  builderType: PenPathBuilderType.Curved,
  style: BrushStyle.Solid,
  markerOptions: DEFAULT_MARKER_OPTIONS,
  solidOptions: DEFAULT_SOLID_OPTIONS,
  texturedOptions: DEFAULT_TEXTURED_OPTIONS,
};

/**
 * Builder creator function type.
 * Each builder type provides a factory function.
 */
export type BuilderCreator = (element: Element, now: number, options?: BuilderOptions) => PenPathBuilder;

/**
 * Options passed to builder creators.
 */
export interface BuilderOptions {
  /** Smooth options (for Simple/Curved) */
  smooth?: SmoothOptions;
  /** Modeler params (for Modeled) */
  modeler?: ModelerParams;
  /** Textured options (for textured style) */
  textured?: TexturedOptions;
}

/**
 * Registry of builder creators by type.
 * Extensible for custom builders.
 */
export const BUILDER_CREATORS: Record<PenPathBuilderType, BuilderCreator> = {
  [PenPathBuilderType.Simple]: (element, now, options) => createSimpleBuilder(element, now, options),
  [PenPathBuilderType.Curved]: (element, now, options) => createCurvedBuilder(element, now, options),
  [PenPathBuilderType.Modeled]: (element, now, options) => createModeledBuilder(element, now, options),
};

/**
 * Create a builder by type (factory function).
 * Matches rnote's new_builder() function.
 */
export function createBuilder(
  type: PenPathBuilderType,
  element: Element,
  now: number,
  options?: BuilderOptions
): PenPathBuilder {
  const creator = BUILDER_CREATORS[type];
  if (!creator) {
    throw new Error(`Unknown builder type: ${type}`);
  }
  return creator(element, now, options);
}

/**
 * Simple builder: emits direct line segments.
 * Baseline implementation, matches current decimation behavior.
 */
function createSimpleBuilder(element: Element, _now: number, _options?: BuilderOptions): PenPathBuilder {
  const segments: Segment[] = [];

  return {
    handleEvent(event: PenEvent, _now: number): BuilderResult {
      switch (event.type) {
        case 'down':
          return { handled: true, propagate: 'stop', progress: { type: 'inProgress' } };
        case 'move':
          segments.push({ type: 'line', end: event.element });
          return { handled: true, propagate: 'stop', progress: { type: 'emitContinue', segments: [{ type: 'line', end: event.element }] } };
        case 'up':
          return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: [] } };
        case 'cancel':
          return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: [] } };
      }
    },
    bounds(): { x: number; y: number; w: number; h: number } | null {
      if (!segments.length) return { x: element.x, y: element.y, w: 0, h: 0 };
      let minX = element.x, minY = element.y, maxX = element.x, maxY = element.y;
      for (const seg of segments) {
        if (seg.end.x < minX) minX = seg.end.x;
        if (seg.end.y < minY) minY = seg.end.y;
        if (seg.end.x > maxX) maxX = seg.end.x;
        if (seg.end.y > maxY) maxY = seg.end.y;
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    },
    draw(ctx: CanvasRenderingContext2D): void {
      ctx.beginPath();
      ctx.moveTo(element.x, element.y);
      for (const seg of segments) {
        ctx.lineTo(seg.end.x, seg.end.y);
      }
      ctx.stroke();
    },
    toPath(): PenPath {
      return { start: element, segments: [...segments] };
    },
  };
}

/**
 * Curved builder: Catmull-Rom spline interpolation.
 * Ported from rnote's PenPathCurvedBuilder.
 * State machine: Start → During → End
 */
function createCurvedBuilder(element: Element, _now: number, _options?: BuilderOptions): PenPathBuilder {
  const segments: Segment[] = [];
  const buffer: Element[] = [element]; // Sliding window of up to 4 points
  let state: 'start' | 'during' | 'end' = 'start';

  return {
    handleEvent(event: PenEvent, _now: number): BuilderResult {
      switch (event.type) {
        case 'down':
          buffer[0] = event.element;
          state = 'start';
          return { handled: true, propagate: 'stop', progress: { type: 'inProgress' } };
        case 'move':
          buffer.push(event.element);
          const emitted: Segment[] = [];

          if (state === 'start') {
            if (buffer.length >= 2) {
              // Emit first line segment
              emitted.push({ type: 'line', end: buffer[1] });
              segments.push({ type: 'line', end: buffer[1] });
              state = 'during';
            }
          } else if (state === 'during') {
            // Need 4 points for Catmull-Rom: p0, p1, p2, p3
            // Emit cubic bezier for p1→p2 using p0,p1,p2,p3
            while (buffer.length >= 4) {
              const [p0, p1, p2, p3] = buffer;
              const bezier = catmullRomToCubicBezier(p0, p1, p2, p3);
              emitted.push({
                type: 'cubic',
                ctrl1: { ...bezier.cp1, pressure: p1.pressure, timestamp: p1.timestamp },
                ctrl2: { ...bezier.cp2, pressure: p2.pressure, timestamp: p2.timestamp },
                end: { ...bezier.end, pressure: p2.pressure, timestamp: p2.timestamp },
              });
              segments.push(emitted[emitted.length - 1]);
              buffer.shift(); // Slide window
            }
          }

          return {
            handled: true,
            propagate: 'stop',
            progress: emitted.length > 0 ? { type: 'emitContinue', segments: emitted } : { type: 'inProgress' },
          };
        case 'up':
          state = 'end';
          // Flush remaining buffer
          const finalSegments: Segment[] = [];
          while (buffer.length >= 3) {
            // For the last points, we need to handle edge cases
            // Pad with last point if needed
            const p0 = buffer[0];
            const p1 = buffer[1];
            const p2 = buffer[2];
            const p3 = buffer[3] ?? p2; // Duplicate last if needed
            const bezier = catmullRomToCubicBezier(p0, p1, p2, p3);
            finalSegments.push({
              type: 'cubic',
              ctrl1: { ...bezier.cp1, pressure: p1.pressure, timestamp: p1.timestamp },
              ctrl2: { ...bezier.cp2, pressure: p2.pressure, timestamp: p2.timestamp },
              end: { ...bezier.end, pressure: p2.pressure, timestamp: p2.timestamp },
            });
            buffer.shift();
          }
          // Handle final 2 points as line
          if (buffer.length === 2) {
            finalSegments.push({ type: 'line', end: buffer[1] });
          }
          segments.push(...finalSegments);
          return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: finalSegments } };
        case 'cancel':
          return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: [] } };
      }
    },
    bounds(): { x: number; y: number; w: number; h: number } | null {
      if (!segments.length && buffer.length < 2) return { x: element.x, y: element.y, w: 0, h: 0 };
      let minX = element.x, minY = element.y, maxX = element.x, maxY = element.y;

      // Check all segments
      for (const seg of segments) {
        updateBoundsForSegment(seg, minX, minY, maxX, maxY);
      }
      // Check buffered points
      for (const el of buffer) {
        if (el.x < minX) minX = el.x;
        if (el.y < minY) minY = el.y;
        if (el.x > maxX) maxX = el.x;
        if (el.y > maxY) maxY = el.y;
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    },
    draw(ctx: CanvasRenderingContext2D): void {
      ctx.beginPath();
      ctx.moveTo(element.x, element.y);
      for (const seg of segments) {
        drawSegment(ctx, seg);
      }
      // Draw buffered but not yet emitted points
      if (state === 'during' && buffer.length >= 2) {
        for (let i = 1; i < buffer.length; i++) {
          ctx.lineTo(buffer[i].x, buffer[i].y);
        }
      }
      ctx.stroke();
    },
    toPath(): PenPath {
      return { start: element, segments: [...segments] };
    },
  };

  function updateBoundsForSegment(
    seg: Segment,
    minX: number, minY: number, maxX: number, maxY: number
  ): void {
    if (seg.end.x < minX) minX = seg.end.x;
    if (seg.end.y < minY) minY = seg.end.y;
    if (seg.end.x > maxX) maxX = seg.end.x;
    if (seg.end.y > maxY) maxY = seg.end.y;
    if (seg.type === 'cubic') {
      if (seg.ctrl1.x < minX) minX = seg.ctrl1.x;
      if (seg.ctrl1.y < minY) minY = seg.ctrl1.y;
      if (seg.ctrl1.x > maxX) maxX = seg.ctrl1.x;
      if (seg.ctrl1.y > maxY) maxY = seg.ctrl1.y;
      if (seg.ctrl2.x < minX) minX = seg.ctrl2.x;
      if (seg.ctrl2.y < minY) minY = seg.ctrl2.y;
      if (seg.ctrl2.x > maxX) maxX = seg.ctrl2.x;
      if (seg.ctrl2.y > maxY) maxY = seg.ctrl2.y;
    }
  }
}

/**
 * Modeled builder: Kalman filter stroke modeler with prediction.
 * Ported from rnote's PenPathModeledBuilder.
 * This is a stub - full implementation requires porting ink_stroke_modeler_rs.
 */
function createModeledBuilder(element: Element, _now: number, _options?: BuilderOptions): PenPathBuilder {
  const segments: Segment[] = [];

  return {
    handleEvent(event: PenEvent, _now: number): BuilderResult {
      switch (event.type) {
        case 'down':
          return { handled: true, propagate: 'stop', progress: { type: 'inProgress' } };
        case 'move':
          // TODO: Feed to stroke modeler, get smoothed segments + prediction
          segments.push({ type: 'line', end: event.element });
          return { handled: true, propagate: 'stop', progress: { type: 'emitContinue', segments: [{ type: 'line', end: event.element }] } };
        case 'up':
          return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: [] } };
        case 'cancel':
          return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: [] } };
      }
    },
    bounds(): { x: number; y: number; w: number; h: number } | null {
      if (!segments.length) return { x: element.x, y: element.y, w: 0, h: 0 };
      let minX = element.x, minY = element.y, maxX = element.x, maxY = element.y;
      for (const seg of segments) {
        if (seg.end.x < minX) minX = seg.end.x;
        if (seg.end.y < minY) minY = seg.end.y;
        if (seg.end.x > maxX) maxX = seg.end.x;
        if (seg.end.y > maxY) maxY = seg.end.y;
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    },
    draw(ctx: CanvasRenderingContext2D): void {
      ctx.beginPath();
      ctx.moveTo(element.x, element.y);
      for (const seg of segments) {
        ctx.lineTo(seg.end.x, seg.end.y);
      }
      ctx.stroke();
    },
    toPath(): PenPath {
      return { start: element, segments: [...segments] };
    },
  };
}

/**
 * Convert Catmull-Rom to Cubic Bezier.
 * Ported from rnote's cubbez.rs:85-113 (new_w_catmull_rom).
 *
 * @param p0 Previous point (P0)
 * @param p1 Start point (P1)
 * @param p2 End point (P2)
 * @param p3 Next point (P3)
 * @param tension Tension parameter (default 1.0)
 * @returns Cubic bezier control points
 */
export function catmullRomToCubicBezier(
  p0: Element,
  p1: Element,
  p2: Element,
  p3: Element,
  tension = 1.0
): { start: Element; cp1: Element; cp2: Element; end: Element } {
  const start = p1;
  const cp1: Element = {
    x: p1.x + (p2.x - p0.x) / (6 * tension),
    y: p1.y + (p2.y - p0.y) / (6 * tension),
    pressure: p1.pressure,
    timestamp: p1.timestamp,
  };
  const cp2: Element = {
    x: p2.x - (p3.x - p1.x) / (6 * tension),
    y: p2.y - (p3.y - p1.y) / (6 * tension),
    pressure: p2.pressure,
    timestamp: p2.timestamp,
  };
  const end = p2;
  return { start, cp1, cp2, end };
}

function drawSegment(ctx: CanvasRenderingContext2D, seg: Segment): void {
  if (seg.type === 'line') {
    ctx.lineTo(seg.end.x, seg.end.y);
  } else if (seg.type === 'quad') {
    ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, seg.end.x, seg.end.y);
  } else if (seg.type === 'cubic') {
    ctx.bezierCurveTo(seg.ctrl1.x, seg.ctrl1.y, seg.ctrl2.x, seg.ctrl2.y, seg.end.x, seg.end.y);
  }
}