import type { ParamDef, ParamRegistry, ResolvedParams } from '../core';

const G = 'Particles';
const GE = 'Emitter';

/**
 * Every tunable the particle sim reads. Values are authored at
 * REFERENCE_PARTICLE_COUNT and a 1080 px tall output; the sim rescales
 * density- and resolution-dependent quantities (see density.ts).
 *
 * Audio gains multiply the matching FeatureFrame band inside the sim, so a
 * preset reacts to audio with no mappings; mappings can still drive the gains.
 * Distances are in world units (output height = 2), times in seconds.
 */
export const PARTICLE_PARAMS: readonly ParamDef[] = [
  { id: 'particles.spring', label: 'Spring', min: 0, max: 400, default: 60, group: G },
  { id: 'particles.drag', label: 'Drag (1/s)', min: 0, max: 30, default: 6, group: G },
  { id: 'particles.noiseAmp', label: 'Curl noise force', min: 0, max: 20, default: 0.8, group: G },
  { id: 'particles.noiseScale', label: 'Curl noise scale', min: 0.1, max: 20, default: 3, group: G },
  { id: 'particles.noiseSpeed', label: 'Curl noise speed', min: 0, max: 5, default: 0.3, group: G },
  { id: 'particles.resample', label: 'Home resample per mask update', min: 0, max: 1, default: 0.02, group: G },
  { id: 'particles.fadeIn', label: 'Body fade in (s)', min: 0, max: 5, default: 0.3, group: G },
  { id: 'particles.fadeOut', label: 'Body fade out (s)', min: 0, max: 5, default: 1, group: G },
  { id: 'particles.capsuleRadius', label: 'Capsule radius (no mask)', min: 0, max: 0.3, default: 0.04, group: G },
  // Bone-capsule sampling blend: 0 = homes from the mask silhouette only, 1 = from bone capsules only.
  // Decided per particle on each rebind from the seeded stream (deterministic, count-independent), and
  // only applies while a mask is present — with no mask the capsule path is already the only source.
  { id: 'particles.capsuleBlend', label: 'Capsule blend (0 mask, 1 capsule)', min: 0, max: 1, default: 0, group: G },
  { id: 'particles.fit', label: 'Fit', min: 0, max: 1, default: 0, group: G, kind: 'enum', options: ['contain', 'cover'] },
  // Audio displacement. Each gain multiplies the matching feature (0..1).
  // Low: body breathes radially from each bone axis (offset x (1 + gain * low)); emitters stream faster.
  { id: 'particles.audioLow', label: 'Low: radial breathing', min: 0, max: 2, default: 0.4, group: G },
  { id: 'particles.audioMid', label: 'Mid: noise boost', min: 0, max: 10, default: 2, group: G },
  { id: 'particles.audioHigh', label: 'High: jitter', min: 0, max: 0.1, default: 0.006, group: G },
  // Onset: outward kick proportional to distance from the bone axis (this value at 0.1 units out); emitters burst.
  { id: 'particles.audioOnset', label: 'Onset: kick', min: 0, max: 100, default: 15, group: G },
  { id: 'particles.audioLoudGlow', label: 'Loudness: glow', min: 0, max: 4, default: 0.6, group: G },
  // Emitter mode: particles born on the skeleton stream outward and fade (see kernels.ts).
  { id: 'particles.emission', label: 'Emission (0 fill, 1 emit)', min: 0, max: 1, default: 0, group: GE },
  { id: 'particles.emitSpeed', label: 'Emit speed', min: 0, max: 2, default: 0.35, group: GE },
  { id: 'particles.emitLife', label: 'Emit lifetime (s)', min: 0.1, max: 5, default: 1.2, group: GE },
  { id: 'particles.emitCore', label: 'Emit core radius', min: 0, max: 0.1, default: 0.012, group: GE },
  { id: 'particles.emitReach', label: 'Emit reach (1 = body edge)', min: 0.25, max: 4, default: 1, group: GE },
  { id: 'particles.emitJoints', label: 'Emit from joints', min: 0, max: 1, default: 0.25, group: GE },
  // Joint-velocity ejection.
  { id: 'particles.ejectThreshold', label: 'Eject speed threshold', min: 0, max: 10, default: 1.2, group: G },
  { id: 'particles.ejectRate', label: 'Eject rate', min: 0, max: 20, default: 2, group: G },
  { id: 'particles.ejectGain', label: 'Eject velocity gain', min: 0, max: 4, default: 1.2, group: G },
  { id: 'particles.ejectSpread', label: 'Eject spread', min: 0, max: 2, default: 0.4, group: G },
  { id: 'particles.ejectLife', label: 'Eject free time (s)', min: 0, max: 4, default: 0.8, group: G },
  // Look.
  { id: 'particles.size', label: 'Point size (px @1080p, ref count)', min: 0.5, max: 16, default: 3, group: G },
  { id: 'particles.sizeVariation', label: 'Size variation', min: 0, max: 1, default: 0.5, group: G },
  { id: 'particles.alpha', label: 'Alpha', min: 0, max: 1, default: 0.12, group: G },
  { id: 'particles.hue', label: 'Hue', min: 0, max: 1, default: 0.6, group: G },
  { id: 'particles.hueSpread', label: 'Hue spread', min: 0, max: 1, default: 0.08, group: G },
  { id: 'particles.saturation', label: 'Saturation', min: 0, max: 1, default: 0.7, group: G },
  { id: 'particles.brightness', label: 'Brightness', min: 0, max: 4, default: 1, group: G },
  { id: 'particles.speedHue', label: 'Hue shift by speed', min: -1, max: 1, default: 0.25, group: G },
];

const DEFAULTS: Readonly<Record<string, number>> = Object.fromEntries(PARTICLE_PARAMS.map((d) => [d.id, d.default]));

export function registerParticleParams(registry: ParamRegistry): void {
  registry.register(...PARTICLE_PARAMS);
}

/** Read a param with its registered default as fallback (works without a registry). */
export function readParam(params: ResolvedParams, id: string, defaults: Readonly<Record<string, number>> = DEFAULTS): number {
  const v = params[id];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const d = defaults[id];
  if (d === undefined) throw new Error(`unknown param ${id}`);
  return d;
}
