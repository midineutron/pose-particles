// particles/: ParticleSim implementation: TSL compute sim, home sampling, bone binding, forces.
// Contracts live in src/core (read-only for module owners).
export { PoseParticleSim } from './sim';
export { PARTICLE_PARAMS, readParam, registerParticleParams } from './params';
export { densityScales, MIN_SPRITE_PX, REFERENCE_HEIGHT_PX, type DensityScales } from './density';
export { buildCandidates, MAX_CANDIDATES, type MaskCandidates } from './homes';
export { BONE_COUNT, SkeletonTracker, imageToWorldScale } from './skeleton';
export { SyntheticPose, syntheticBoneRadius, type SyntheticPoseOptions } from './synthetic';

import type { ParamRegistry } from '../core';
import { registerPostParams } from '../post';
import { registerParticleParams } from './params';

/** Register every param the visual engine (particles + post) reads. */
export function registerVisualParams(registry: ParamRegistry): void {
  registerParticleParams(registry);
  registerPostParams(registry);
}
