/**
 * Core pen path data structures, ported from rnote's penpath module.
 * These replace raw Point[] arrays with a structured path representation
 * that supports different segment types (lines, quadratic/cubic beziers).
 */

import type { Point } from '../types';

/**
 * A single input element: position + pressure + timestamp.
 * Equivalent to rnote's Element { pos: Vector2, pressure: f64 }.
 */
export interface Element {
  x: number;
  y: number;
  pressure: number;  // 0..1
  timestamp: number; // ms since epoch (performance.now())
}

/**
 * Segment types for the pen path.
 * Ported from rnote's Segment enum: LineTo | QuadBezTo | CubBezTo.
 * All segments have an `end` element; curves have control points.
 */
export type Segment =
  | { type: 'line'; end: Element }
  | { type: 'quad'; ctrl: Element; end: Element }
  | { type: 'cubic'; ctrl1: Element; ctrl2: Element; end: Element };

/**
 * A complete pen path: starting element + list of segments.
 * This is the serialized form of a smoothed stroke.
 */
export interface PenPath {
  start: Element;
  segments: Segment[];
}

/**
 * Pen event types for the builder state machine.
 * Ported from rnote's PenEvent.
 */
export type PenEvent =
  | { type: 'down'; element: Element }
  | { type: 'move'; element: Element }
  | { type: 'up'; element: Element }
  | { type: 'cancel' };

/**
 * Builder progress events returned by handleEvent().
 * Ported from rnote's BuilderProgress.
 */
export type BuilderProgress =
  | { type: 'inProgress' }
  | { type: 'emitContinue'; segments: Segment[] }
  | { type: 'finished'; segments: Segment[] };

/**
 * Result from builder.handleEvent().
 * Ported from rnote's EventResult<BuilderProgress>.
 */
export interface BuilderResult {
  handled: boolean;
  propagate: 'stop' | 'proceed';
  progress: BuilderProgress;
}

/**
 * Interface for all pen path builders.
 * Ported from rnote's Buildable trait.
 */
export interface PenPathBuilder {
  /** Process a pen event, return progress */
  handleEvent(event: PenEvent, now: number): BuilderResult;
  /** Get current bounds of the path (for hit testing / culling) */
  bounds(): { x: number; y: number; w: number; h: number } | null;
  /** Draw the current path (for live preview) */
  draw(ctx: CanvasRenderingContext2D): void;
  /** Get the final path */
  toPath(): PenPath;
}

/**
 * Create a PenPath from raw points (for backwards compatibility / import).
 */
export function penPathFromPoints(points: Point[], basePressure = 0.5): PenPath {
  if (points.length === 0) {
    return { start: { x: 0, y: 0, pressure: basePressure, timestamp: 0 }, segments: [] };
  }
  const start: Element = {
    x: points[0].x,
    y: points[0].y,
    pressure: points[0].w, // using w as pressure proxy
    timestamp: 0,
  };
  const segments: Segment[] = [];
  for (let i = 1; i < points.length; i++) {
    segments.push({
      type: 'line',
      end: {
        x: points[i].x,
        y: points[i].y,
        pressure: points[i].w,
        timestamp: 0,
      },
    });
  }
  return { start, segments };
}

/**
 * Convert a PenPath back to Points (for rendering with existing pipeline).
 * Properly samples cubic bezier segments to preserve curve smoothness.
 */
export function pointsFromPenPath(path: PenPath): Point[] {
  const points: Point[] = [
    { x: path.start.x, y: path.start.y, w: path.start.pressure },
  ];

  for (const seg of path.segments) {
    if (seg.type === 'line') {
      points.push({ x: seg.end.x, y: seg.end.y, w: seg.end.pressure });
    } else if (seg.type === 'cubic') {
      // Sample the cubic bezier at ~0.5mm intervals for smooth rendering
      const start = points[points.length - 1]
      const dx = seg.end.x - start.x
      const dy = seg.end.y - start.y
      const len = Math.hypot(dx, dy)
      const steps = Math.max(1, Math.ceil(len / 0.5))

      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const mt = 1 - t
        const x = mt * mt * mt * start.x + 3 * mt * mt * t * seg.ctrl1.x + 3 * mt * t * t * seg.ctrl2.x + t * t * t * seg.end.x
        const y = mt * mt * mt * start.y + 3 * mt * mt * t * seg.ctrl1.y + 3 * mt * t * t * seg.ctrl2.y + t * t * t * seg.end.y
        // Interpolate pressure along the curve
        const p = mt * mt * mt * start.w + 3 * mt * mt * t * seg.ctrl1.pressure + 3 * mt * t * t * seg.ctrl2.pressure + t * t * t * seg.end.pressure
        points.push({ x, y, w: p })
      }
    }
    // Note: quad segments not used in Catmull-Rom, but handle for completeness
    else if (seg.type === 'quad') {
      const start = points[points.length - 1]
      const dx = seg.end.x - start.x
      const dy = seg.end.y - start.y
      const len = Math.hypot(dx, dy)
      const steps = Math.max(1, Math.ceil(len / 0.5))

      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const mt = 1 - t
        const x = mt * mt * start.x + 2 * mt * t * seg.ctrl.x + t * t * seg.end.x
        const y = mt * mt * start.y + 2 * mt * t * seg.ctrl.y + t * t * seg.end.y
        const p = mt * mt * start.w + 2 * mt * t * seg.ctrl.pressure + t * t * seg.end.pressure
        points.push({ x, y, w: p })
      }
    }
  }
  return points;
}

/**
 * Calculate bounds of a PenPath.
 */
export function penPathBounds(path: PenPath): { x: number; y: number; w: number; h: number } | null {
  if (!path.segments.length) {
    return { x: path.start.x, y: path.start.y, w: 0, h: 0 };
  }
  let minX = path.start.x;
  let minY = path.start.y;
  let maxX = path.start.x;
  let maxY = path.start.y;
  for (const seg of path.segments) {
    if (seg.end.x < minX) minX = seg.end.x;
    if (seg.end.y < minY) minY = seg.end.y;
    if (seg.end.x > maxX) maxX = seg.end.x;
    if (seg.end.y > maxY) maxY = seg.end.y;
    if (seg.type === 'quad') {
      if (seg.ctrl.x < minX) minX = seg.ctrl.x;
      if (seg.ctrl.y < minY) minY = seg.ctrl.y;
      if (seg.ctrl.x > maxX) maxX = seg.ctrl.x;
      if (seg.ctrl.y > maxY) maxY = seg.ctrl.y;
    } else if (seg.type === 'cubic') {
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
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * Draw a PenPath to a canvas context.
 */
export function drawPenPath(ctx: CanvasRenderingContext2D, path: PenPath): void {
  ctx.beginPath();
  ctx.moveTo(path.start.x, path.start.y);
  for (const seg of path.segments) {
    if (seg.type === 'line') {
      ctx.lineTo(seg.end.x, seg.end.y);
    } else if (seg.type === 'quad') {
      ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, seg.end.x, seg.end.y);
    } else if (seg.type === 'cubic') {
      ctx.bezierCurveTo(seg.ctrl1.x, seg.ctrl1.y, seg.ctrl2.x, seg.ctrl2.y, seg.end.x, seg.end.y);
    }
  }
}

/**
 * Convert Catmull-Rom spline segment to Cubic Bezier.
 * Ported from rnote's cubbez.rs.
 * Given 4 points p0, p1, p2, p3, creates a cubic bezier from p1 to p2
 * with control points that match the Catmull-Rom spline.
 */
export function catmullRomToCubicBezier(
  p0: Element,
  p1: Element,
  p2: Element,
  p3: Element,
  tension = 1.0
): { start: Element; cp1: Element; cp2: Element; end: Element } {
  const start = p1;
  const cp1 = {
    x: p1.x + (p2.x - p0.x) / (6 * tension),
    y: p1.y + (p2.y - p0.y) / (6 * tension),
    pressure: p1.pressure,
    timestamp: p1.timestamp,
  };
  const cp2 = {
    x: p2.x - (p3.x - p1.x) / (6 * tension),
    y: p2.y - (p3.y - p1.y) / (6 * tension),
    pressure: p2.pressure,
    timestamp: p2.timestamp,
  };
  const end = p2;
  return { start, cp1, cp2, end };
}