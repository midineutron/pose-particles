/**
 * Mapping curves: shape a normalized input t in [0, 1] to [0, 1].
 *
 * Core's CurveType is the persisted set. EXTRA_CURVES are curves this module
 * implements that core does not list yet (change requested); once core adds
 * them, MappingCurve collapses to CurveType and the compat shim in preset.ts
 * becomes a no-op.
 */
import { CURVE_TYPES, type CurveType } from '../core';

export const EXTRA_CURVES = ['easeIn', 'easeOut', 'sine'] as const;
export type ExtraCurve = (typeof EXTRA_CURVES)[number];
export type MappingCurve = CurveType | ExtraCurve;

/** Every curve the engine evaluates, core curves first, no duplicates. */
export const MAPPING_CURVES: readonly MappingCurve[] = [
  ...CURVE_TYPES,
  ...EXTRA_CURVES.filter((c) => !(CURVE_TYPES as readonly string[]).includes(c)),
];

export const isMappingCurve = (v: unknown): v is MappingCurve => MAPPING_CURVES.includes(v as MappingCurve);

/** Steepness of 'exp' and 'log'. exp and log are exact inverses of each other. */
const K = 4;
const EXP_NORM = Math.exp(K) - 1;

/**
 * Apply `curve` to t. Input is clamped to [0, 1]; every curve maps 0 -> 0 and
 * 1 -> 1 except 'sine', which is a 0 -> 1 -> 0 pulse per cycle (meant for
 * musical phase sources: beatPhase 0 and 1 are the same instant).
 *
 * - linear:     t
 * - easeIn:     t^2 (slow start)
 * - easeOut:    1 - (1 - t)^2 (fast start)
 * - exp:        (e^(4t) - 1) / (e^4 - 1) (strong slow start; emphasises peaks)
 * - log:        ln(1 + (e^4 - 1) t) / 4 (inverse of exp; lifts quiet input)
 * - smoothstep: 3t^2 - 2t^3
 * - step:       0 below 0.5, 1 at or above
 * - sine:       0.5 - 0.5 cos(2 pi t)
 */
export function applyCurve(curve: MappingCurve, t: number): number {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  switch (curve) {
    case 'linear':
      return x;
    case 'easeIn':
      return x * x;
    case 'easeOut':
      return 1 - (1 - x) * (1 - x);
    case 'exp':
      return (Math.exp(K * x) - 1) / EXP_NORM;
    case 'log':
      return Math.log1p(EXP_NORM * x) / K;
    case 'smoothstep':
      return x * x * (3 - 2 * x);
    case 'step':
      return x >= 0.5 ? 1 : 0;
    case 'sine':
      return 0.5 - 0.5 * Math.cos(2 * Math.PI * x);
  }
}
