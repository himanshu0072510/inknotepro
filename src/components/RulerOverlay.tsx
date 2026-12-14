import { useRef } from 'react'
import type { RulerSettings } from '../types'
import {
  PROTRACTOR_RADIUS,
  RULER_HEIGHT,
  RULER_LENGTH,
  UNITS_PER_IN,
  UNITS_PER_MM,
  snapRulerAngle,
} from '../ink/ruler'

/**
 * The ruler and the protractor on the page: a translucent strip (or half disc) that a reader
 * drags around with their off hand while the pen draws along its edge.
 *
 * The face is pointer-transparent — a pen stroke passes straight through it, which is what
 * lets the nib run along the edge — and only the two knobs take the pointer: the ring at the
 * origin moves the edge, the ring at the far end turns it. Fingers and the mouse drag the
 * knobs; the stylus draws. It is exactly the physical arrangement: one hand holds the rule,
 * the other writes.
 */

/** One mark on the ruler: how far along the edge it sits, how long it is, and its number. */
interface Tick {
  at: number
  len: number
  label?: string
}

/** A 15 cm rule: a mark every millimetre, a long one every centimetre with its number. */
function metricTicks(): Tick[] {
  const out: Tick[] = []
  for (let mm = 0; mm * UNITS_PER_MM <= RULER_LENGTH + 0.01; mm++) {
    const long = mm % 10 === 0
    out.push({ at: mm * UNITS_PER_MM, len: long ? 13 : mm % 5 === 0 ? 8 : 5, label: long ? String(mm / 10) : undefined })
  }
  return out
}

/** The same rule in inches: sixteenths, a long mark every half inch, numbers at the inches. */
function imperialTicks(): Tick[] {
  const out: Tick[] = []
  const step = UNITS_PER_IN / 16
  const count = Math.floor(RULER_LENGTH / step)
  for (let i = 0; i <= count; i++) {
    const inch = i % 16 === 0
    out.push({
      at: i * step,
      len: inch ? 13 : i % 8 === 0 ? 10 : i % 4 === 0 ? 7 : 5,
      label: inch ? String(i / 16) : undefined,
    })
  }
  return out
}

/** A protractor: a mark every degree, a long one every five, numbers every ten. */
function protractorTicks(): { deg: number; len: number; label?: string }[] {
  const out: { deg: number; len: number; label?: string }[] = []
  for (let deg = 0; deg <= 180; deg++) {
    const long = deg % 5 === 0
    out.push({ deg, len: long ? 15 : 7, label: deg % 10 === 0 ? String(deg) : undefined })
  }
  return out
}

const METRIC = metricTicks()
const IMPERIAL = imperialTicks()
const DEGREES = protractorTicks()

export function RulerOverlay({
  ruler,
  toPage,
  onRuler,
}: {
  ruler: RulerSettings
  /** screen point -> page units, the same mapping the ink layers use */
  toPage: (clientX: number, clientY: number) => { x: number; y: number }
  onRuler: (patch: Partial<RulerSettings>) => void
}) {
  const grab = useRef<
    | { mode: 'move'; px: number; py: number; x: number; y: number }
    | { mode: 'turn'; offset: number }
    | null
  >(null)

  const startDrag = (mode: 'move' | 'turn') => (e: React.PointerEvent<HTMLButtonElement>) => {
    // the page's own handlers must not hear about this: the pen draws, the knobs do not
    e.stopPropagation()
    e.preventDefault()
    const p = toPage(e.clientX, e.clientY)
    if (mode === 'move') grab.current = { mode, px: p.x, py: p.y, x: ruler.x, y: ruler.y }
    else grab.current = { mode, offset: Math.atan2(p.y - ruler.y, p.x - ruler.x) - ruler.angle }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const g = grab.current
    if (!g) return
    e.stopPropagation()
    const p = toPage(e.clientX, e.clientY)
    if (g.mode === 'move') {
      onRuler({ x: Math.round((g.x + p.x - g.px) * 10) / 10, y: Math.round((g.y + p.y - g.py) * 10) / 10 })
    } else {
      onRuler({ angle: snapRulerAngle(Math.atan2(p.y - ruler.y, p.x - ruler.x) - g.offset) })
    }
  }

  const endDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    grab.current = null
    e.stopPropagation()
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }

  const isRule = ruler.kind === 'ruler'
  const far = isRule ? RULER_LENGTH : PROTRACTOR_RADIUS

  return (
    <div
      className="ruler-overlay"
      style={{ left: ruler.x, top: ruler.y, transform: `rotate(${ruler.angle}rad)` }}
    >
      {isRule ? (
        <svg
          aria-hidden="true"
          className="ruler-face"
          width={RULER_LENGTH}
          height={RULER_HEIGHT}
          viewBox={`0 0 ${RULER_LENGTH} ${RULER_HEIGHT}`}
        >
          <rect x={0} y={0} width={RULER_LENGTH} height={RULER_HEIGHT} className="ruler-plastic" />
          <line x1={0} y1={0} x2={RULER_LENGTH} y2={0} className="ruler-edge" />
          {(ruler.imperial ? IMPERIAL : METRIC).map((t, i) => (
            <line key={i} x1={t.at} y1={0} x2={t.at} y2={t.len} className="ruler-tick" />
          ))}
          {(ruler.imperial ? IMPERIAL : METRIC).map((t, i) =>
            t.label === undefined ? null : (
              <text
                key={i}
                x={t.at + (t.at > RULER_LENGTH - 22 ? -3 : 3)}
                y={24}
                textAnchor={t.at > RULER_LENGTH - 22 ? 'end' : 'start'}
                className="ruler-num"
              >
                {t.label}
              </text>
            ),
          )}
        </svg>
      ) : (
        <svg
          aria-hidden="true"
          className="ruler-face"
          style={{ left: -PROTRACTOR_RADIUS }}
          width={PROTRACTOR_RADIUS * 2}
          height={PROTRACTOR_RADIUS + 12}
          viewBox={`0 0 ${PROTRACTOR_RADIUS * 2} ${PROTRACTOR_RADIUS + 12}`}
        >
          <path
            d={`M 0 6 A ${PROTRACTOR_RADIUS} ${PROTRACTOR_RADIUS} 0 0 0 ${PROTRACTOR_RADIUS * 2} 6 Z`}
            className="ruler-plastic"
          />
          <line x1={0} y1={6} x2={PROTRACTOR_RADIUS * 2} y2={6} className="ruler-edge" />
          <circle cx={PROTRACTOR_RADIUS} cy={6} r={9} className="ruler-tick" />
          {DEGREES.map((t) => {
            // 0° is the right end of the baseline and 180° the left, measured through the body
            const a = (t.deg * Math.PI) / 180
            const ux = Math.cos(a)
            const uy = Math.sin(a)
            const r0 = PROTRACTOR_RADIUS - t.len
            return (
              <line
                key={t.deg}
                x1={PROTRACTOR_RADIUS + ux * r0}
                y1={6 + uy * r0}
                x2={PROTRACTOR_RADIUS + ux * PROTRACTOR_RADIUS}
                y2={6 + uy * PROTRACTOR_RADIUS}
                className="ruler-tick"
              />
            )
          })}
          {DEGREES.map((t) =>
            t.label === undefined ? null : (
              <text
                key={t.deg}
                x={PROTRACTOR_RADIUS + Math.cos((t.deg * Math.PI) / 180) * (PROTRACTOR_RADIUS - 34)}
                y={6 + Math.sin((t.deg * Math.PI) / 180) * (PROTRACTOR_RADIUS - 34)}
                className="ruler-num"
                textAnchor="middle"
                dominantBaseline="middle"
              >
                {t.label}
              </text>
            ),
          )}
        </svg>
      )}

      <button
        className="ruler-handle"
        style={{ left: 0, top: 0 }}
        onPointerDown={startDrag('move')}
        onPointerMove={onMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={(e) => e.stopPropagation()}
        title={isRule ? 'Drag the ruler' : 'Drag the protractor'}
        aria-label={isRule ? 'Move the ruler' : 'Move the protractor'}
      />
      <button
        className="ruler-handle turn"
        style={{ left: far, top: 0 }}
        onPointerDown={startDrag('turn')}
        onPointerMove={onMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={(e) => e.stopPropagation()}
        title="Turn it to any angle"
        aria-label={isRule ? 'Turn the ruler' : 'Turn the protractor'}
      />
    </div>
  )
}
