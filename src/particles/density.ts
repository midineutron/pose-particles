import { REFERENCE_PARTICLE_COUNT } from '../core';

/** Output height at which `particles.size` is authored. */
export const REFERENCE_HEIGHT_PX = 1080;
/** Smallest sprite we rasterize; below this, alpha carries the remaining density compensation. */
export const MIN_SPRITE_PX = 1.5;

export interface DensityScales {
  /** Sprite diameter in output pixels. */
  readonly sizePx: number;
  /** Sprite diameter in world units (output height = 2). */
  readonly sizeWorld: number;
  /** Multiplier on per-particle alpha. */
  readonly alphaScale: number;
}

/**
 * Count- and resolution-independent sprite scaling.
 *
 * With additive blending the expected image energy is
 * count * area_px * alpha. A preset authored at REFERENCE_PARTICLE_COUNT with
 * diameter `sizeRefPx` at 1080p must deposit the same energy per unit of
 * frame area at any count and resolution, so each particle gets
 * E = (sizeRefPx * height / 1080)^2 * ref / count pixel-units of energy.
 * Diameter is sqrt(E) clamped to MIN_SPRITE_PX; alpha absorbs the rest
 * (E / diameter^2, capped at 1 when count is below reference).
 */
export function densityScales(count: number, heightPx: number, sizeRefPx: number): DensityScales {
  const ratio = REFERENCE_PARTICLE_COUNT / Math.max(1, count);
  const refPx = sizeRefPx * (heightPx / REFERENCE_HEIGHT_PX);
  const energy = refPx * refPx * ratio;
  const sizePx = Math.max(MIN_SPRITE_PX, Math.sqrt(energy));
  const alphaScale = Math.min(1, energy / (sizePx * sizePx));
  return { sizePx, sizeWorld: (sizePx * 2) / heightPx, alphaScale };
}
