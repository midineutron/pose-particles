import type { ParamDef, ParamRegistry, ResolvedParams } from '../core';

const G = 'Post';
const V = 'Video';

/** post.videoBlend values. */
export const VIDEO_BLEND_MODES = ['normal', 'screen', 'add'] as const;

export const POST_PARAMS: readonly ParamDef[] = [
  // Video background (see PostChain): 0 = particles on black.
  { id: 'post.videoOpacity', label: 'Video opacity', min: 0, max: 1, default: 0, group: V },
  { id: 'post.videoBlend', label: 'Video blend', min: 0, max: 2, default: 0, group: V, kind: 'enum', options: VIDEO_BLEND_MODES },
  { id: 'post.videoSaturation', label: 'Video saturation', min: 0, max: 1, default: 1, group: V },
  { id: 'post.bloomStrength', label: 'Bloom strength', min: 0, max: 3, default: 0.5, group: G },
  { id: 'post.bloomRadius', label: 'Bloom radius', min: 0, max: 1, default: 0.4, group: G },
  { id: 'post.bloomThreshold', label: 'Bloom threshold', min: 0, max: 2, default: 0.5, group: G },
  { id: 'post.trailHalfLife', label: 'Trail half-life (s)', min: 0, max: 2, default: 0.06, group: G },
  { id: 'post.trailZoom', label: 'Trail zoom (per s)', min: -1, max: 1, default: 0, group: G },
  { id: 'post.exposure', label: 'Exposure', min: 0, max: 4, default: 1, group: G },
];

const DEFAULTS: Readonly<Record<string, number>> = Object.fromEntries(POST_PARAMS.map((d) => [d.id, d.default]));

export function registerPostParams(registry: ParamRegistry): void {
  registry.register(...POST_PARAMS);
}

export function readPostParam(params: ResolvedParams, id: string): number {
  const v = params[id];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const d = DEFAULTS[id];
  if (d === undefined) throw new Error(`unknown param ${id}`);
  return d;
}

/** Per-frame trail retention for a half-life in seconds at a fixed step dt. 0 disables trails. */
export function trailDecay(halfLifeSec: number, dt: number): number {
  return halfLifeSec <= 0 ? 0 : Math.pow(0.5, dt / halfLifeSec);
}
