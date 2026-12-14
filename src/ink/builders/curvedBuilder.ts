/**
 * Curved Builder - Catmull-Rom spline stroke construction.
 * Ported from rnote's penpathcurvedbuilder.rs.
 *
 * State machine:
 * - Start: buffer first 2 points, emit LineTo
 * - During: sliding window of 4 points, emit CubicBezier per step
 * - End: flush remaining buffered points
 */

import type { Element, Segment, PenPath, PenEvent, BuilderResult } from '../penpath'
import { catmullRomToCubicBezier } from '../penpath'

type CurvedState =
  | { phase: 'start'; buffer: Element[] }
  | { phase: 'during'; pending: Element[] } // pending holds up to 3 elements
  | { phase: 'end' }

export class CurvedBuilder {
  private state: CurvedState
  private startElement: Element | null = null
  private segments: Segment[] = []
  private readonly minDistance = 0.35 // same as decimate min

  constructor() {
    this.state = { phase: 'start', buffer: [] }
  }

  /** Process a pen event and return progress */
  handleEvent(event: PenEvent, _now: number): BuilderResult {
    switch (event.type) {
      case 'down':
        return this.handleDown(event.element)
      case 'move':
        return this.handleMove(event.element)
      case 'up':
        return this.handleUp(event.element)
      case 'cancel':
        return this.handleCancel()
    }
  }

  /** Get current bounds of the path (for hit testing / culling) */
  bounds(): { x: number; y: number; w: number; h: number } | null {
    if (!this.startElement && this.segments.length === 0) return null

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity

    if (this.startElement) {
      minX = this.startElement.x
      minY = this.startElement.y
      maxX = this.startElement.x
      maxY = this.startElement.y
    }

    for (const seg of this.segments) {
      if (seg.end.x < minX) minX = seg.end.x
      if (seg.end.y < minY) minY = seg.end.y
      if (seg.end.x > maxX) maxX = seg.end.x
      if (seg.end.y > maxY) maxY = seg.end.y

      if (seg.type === 'quad') {
        if (seg.ctrl.x < minX) minX = seg.ctrl.x
        if (seg.ctrl.y < minY) minY = seg.ctrl.y
        if (seg.ctrl.x > maxX) maxX = seg.ctrl.x
        if (seg.ctrl.y > maxY) maxY = seg.ctrl.y
      } else if (seg.type === 'cubic') {
        if (seg.ctrl1.x < minX) minX = seg.ctrl1.x
        if (seg.ctrl1.y < minY) minY = seg.ctrl1.y
        if (seg.ctrl1.x > maxX) maxX = seg.ctrl1.x
        if (seg.ctrl1.y > maxY) maxY = seg.ctrl1.y
        if (seg.ctrl2.x < minX) minX = seg.ctrl2.x
        if (seg.ctrl2.y < minY) minY = seg.ctrl2.y
        if (seg.ctrl2.x > maxX) maxX = seg.ctrl2.x
        if (seg.ctrl2.y > maxY) maxY = seg.ctrl2.y
      }
    }

    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
  }

  /** Draw the current path (for live preview) */
  draw(ctx: CanvasRenderingContext2D): void {
    if (!this.startElement) return

    ctx.beginPath()
    ctx.moveTo(this.startElement.x, this.startElement.y)

    for (const seg of this.segments) {
      if (seg.type === 'line') {
        ctx.lineTo(seg.end.x, seg.end.y)
      } else if (seg.type === 'quad') {
        ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, seg.end.x, seg.end.y)
      } else if (seg.type === 'cubic') {
        ctx.bezierCurveTo(seg.ctrl1.x, seg.ctrl1.y, seg.ctrl2.x, seg.ctrl2.y, seg.end.x, seg.end.y)
      }
    }
    ctx.stroke()
  }

  /** Get the final path */
  toPath(): PenPath {
    return {
      start: this.startElement ?? { x: 0, y: 0, pressure: 0.5, timestamp: 0 },
      segments: [...this.segments],
    }
  }

  private handleDown(element: Element): BuilderResult {
    if (this.state.phase !== 'start') {
      return { handled: false, propagate: 'proceed', progress: { type: 'inProgress' } }
    }

    this.state.buffer = [element]
    this.startElement = element

    return { handled: true, propagate: 'stop', progress: { type: 'inProgress' } }
  }

  private handleMove(element: Element): BuilderResult {
    if (this.state.phase === 'start') {
      // Add to buffer
      this.state.buffer.push(element)

      if (this.state.buffer.length >= 2) {
        // Emit first line segment from buffer[0] to buffer[1]
        this.segments.push({ type: 'line', end: this.state.buffer[1] })

        // Transition to during phase with first 3 elements buffered
        const pending = [this.state.buffer[0], this.state.buffer[1]]
        if (this.state.buffer.length >= 3) {
          pending.push(this.state.buffer[2])
        }
        this.state = { phase: 'during', pending }
      }

      return { handled: true, propagate: 'stop', progress: { type: 'inProgress' } }
    }

    if (this.state.phase === 'during') {
      // Decimate: only process if the new point is far enough from the last emitted point
      const lastEmitted = this.segments[this.segments.length - 1]?.end ?? this.startElement
      if (lastEmitted && this.distance(lastEmitted, element) < this.minDistance) {
        // Too close, skip this point entirely
        return { handled: true, propagate: 'stop', progress: { type: 'inProgress' } }
      }

      // Add to pending buffer (only points that pass decimation)
      this.state.pending.push(element)

      // We have 4 points for Catmull-Rom: pending[0], pending[1], pending[2], element
      // But element is already the last in pending, so we need pending.length >= 4
      // Actually, pending has the last 3 points, and element is the new 4th
      // Wait - element was just pushed, so pending now has the new point at the end
      // We need pending[0], pending[1], pending[2], pending[3] for 4 points
      if (this.state.pending.length >= 4) {
        const p0 = this.state.pending[0]
        const p1 = this.state.pending[1]
        const p2 = this.state.pending[2]
        const p3 = this.state.pending[3]

        // Use higher tension (1.5) to reduce control point overshoot
      // This prevents polygon fill artifacts (self-intersections) with variable-width strokes
      const bezier = catmullRomToCubicBezier(p0, p1, p2, p3, 1.5)

        this.segments.push({
          type: 'cubic',
          ctrl1: { ...bezier.cp1, pressure: p1.pressure, timestamp: p1.timestamp },
          ctrl2: { ...bezier.cp2, pressure: p2.pressure, timestamp: p2.timestamp },
          end: { ...bezier.end, pressure: p2.pressure, timestamp: p2.timestamp },
        })

        // Shift the window: keep p1, p2, p3 as new pending (last 3 points)
        this.state.pending = [p1, p2, p3]
      }

      return { handled: true, propagate: 'stop', progress: { type: 'emitContinue', segments: this.segments } }
    }

    return { handled: false, propagate: 'proceed', progress: { type: 'inProgress' } }
  }

  private handleUp(element: Element): BuilderResult {
    if (this.state.phase === 'start') {
      // Only one point - just a dot
      this.startElement = element
      this.state = { phase: 'end' }
      return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: [] } }
    }

    if (this.state.phase === 'during') {
      // Add the final point to pending (with decimation check)
      const lastEmitted = this.segments[this.segments.length - 1]?.end ?? this.startElement
      if (lastEmitted && this.distance(lastEmitted, element) >= this.minDistance) {
        this.state.pending.push(element)
      }

      // Flush remaining buffered points
      // pending has the last 3 points. The last emitted segment ended at pending[1] (p2 of last bezier)
      // We need to connect to the final point
      if (this.state.pending.length >= 2) {
        const last = this.state.pending[this.state.pending.length - 1]
        const lastSegment = this.segments[this.segments.length - 1]

        // Check if we need to add a final line segment
        if (!lastSegment ||
            (lastSegment.type === 'cubic' && (lastSegment.end.x !== last.x || lastSegment.end.y !== last.y)) ||
            (lastSegment.type === 'line' && (lastSegment.end.x !== last.x || lastSegment.end.y !== last.y))) {
          this.segments.push({ type: 'line', end: last })
        }
      }

      this.state = { phase: 'end' }
      return { handled: true, propagate: 'stop', progress: { type: 'finished', segments: this.segments } }
    }

    return { handled: false, propagate: 'proceed', progress: { type: 'finished', segments: this.segments } }
  }

  private handleCancel(): BuilderResult {
    this.reset()
    return { handled: true, propagate: 'stop', progress: { type: 'inProgress' } }
  }

  private distance(a: Element, b: Element): number {
    const dx = a.x - b.x
    const dy = a.y - b.y
    return Math.hypot(dx, dy)
  }

  private reset(): void {
    this.state = { phase: 'start', buffer: [] }
    this.startElement = null
    this.segments = []
  }
}