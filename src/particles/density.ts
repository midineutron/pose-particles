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
 * Count-, resolution- and placement-independent sprite scaling.
 *
 * With additive blending the expected image energy is
 * count * area_px * alpha. A preset authored at REFERENCE_PARTICLE_COUNT with
 * diameter `sizeRefPx` for a source image 1080 px tall must deposit the same
 * energy per unit of image area at any count, resolution and placement, so
 * each particle gets E = (sizeRefPx * imageHeight / 1080)^2 * ref / count
 * pixel-units of energy, where imageHeight = heightPx * contentScale is the
 * placed source image height (contentScale = 1 when the image spans the output
 * height; 9/16 squared for 16:9 contained in 9:16 would otherwise put ~10x the
 * energy on the smaller body). Diameter is sqrt(E) clamped to MIN_SPRITE_PX;
 * alpha absorbs the rest (E / diameter^2, capped at 1 when count is below reference).
 */
export function densityScales(count: number, heightPx: number, sizeRefPx: number, contentScale = 1): DensityScales {
  const ratio = REFERENCE_PARTICLE_COUNT / Math.max(1, count);
  const refPx = sizeRefPx * ((heightPx * contentScale) / REFERENCE_HEIGHT_PX);
  const energy = refPx * refPx * ratio;
  const sizePx = Math.max(MIN_SPRITE_PX, Math.sqrt(energy));
  const alphaScale = Math.min(1, energy / (sizePx * sizePx));
  return { sizePx, sizeWorld: (sizePx * 2) / heightPx, alphaScale };
}
