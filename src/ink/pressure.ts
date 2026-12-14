/**
 * Pressure curve types, ported from rnote's PressureCurve enum.
 * Each curve defines how stylus pressure (0..1) maps to stroke width multiplier.
 */
export enum PressureCurve {
  /** Constant width regardless of pressure */
  Const = 'const',
  /** Linear: width * pressure */
  Linear = 'linear',
  /** Square root: width * sqrt(pressure) - gentle start */
  Sqrt = 'sqrt',
  /** Cube root: width * cbrt(pressure) - even gentler start */
  Cbrt = 'cbrt',
  /** Quadratic: width * pressure^2 - requires firm pressure */
  Pow2 = 'pow2',
  /** Cubic: width * pressure^3 - very firm pressure needed */
  Pow3 = 'pow3',
}

/**
 * Apply a pressure curve to a base width.
 * @param curve The pressure curve to apply
 * @param width Base stroke width
 * @param pressure Stylus pressure (0..1, where 0.5 is neutral for mouse/finger)
 * @returns Adjusted width
 */
export function applyPressureCurve(curve: PressureCurve, width: number, pressure: number): number {
  const p = Math.max(0, Math.min(1, pressure)); // clamp to [0, 1]
  switch (curve) {
    case PressureCurve.Const:
      return width;
    case PressureCurve.Linear:
      return width * p;
    case PressureCurve.Sqrt:
      return width * Math.sqrt(p);
    case PressureCurve.Cbrt:
      return width * Math.cbrt(p);
    case PressureCurve.Pow2:
      return width * p * p;
    case PressureCurve.Pow3:
      return width * p * p * p;
  }
}

/**
 * Convert a legacy numeric curve value (from old NibProfile.curve) to a PressureCurve.
 * Used for backwards compatibility with existing profiles.
 */
export function pressureCurveFromLegacy(value: number): PressureCurve {
  if (value >= 1.2) return PressureCurve.Pow2;
  if (value >= 1.05) return PressureCurve.Pow3;
  if (value >= 0.95) return PressureCurve.Linear;
  if (value >= 0.85) return PressureCurve.Sqrt;
  return PressureCurve.Cbrt;
}

/**
 * Get a human-readable label for a pressure curve.
 */
export function pressureCurveLabel(curve: PressureCurve): string {
  switch (curve) {
    case PressureCurve.Const:
      return 'Constant';
    case PressureCurve.Linear:
      return 'Linear';
    case PressureCurve.Sqrt:
      return 'Square Root';
    case PressureCurve.Cbrt:
      return 'Cube Root';
    case PressureCurve.Pow2:
      return 'Quadratic';
    case PressureCurve.Pow3:
      return 'Cubic';
  }
}

/**
 * Get a short description of how the curve feels.
 */
export function pressureCurveDescription(curve: PressureCurve): string {
  switch (curve) {
    case PressureCurve.Const:
      return 'Same width regardless of pressure';
    case PressureCurve.Linear:
      return 'Width scales directly with pressure';
    case PressureCurve.Sqrt:
      return 'Gentle start, firms up quickly';
    case PressureCurve.Cbrt:
      return 'Very gentle start, gradual firming';
    case PressureCurve.Pow2:
      return 'Needs firm pressure to widen';
    case PressureCurve.Pow3:
      return 'Needs very firm pressure to widen';
  }
}