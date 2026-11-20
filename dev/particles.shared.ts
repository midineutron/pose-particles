import type { FeatureFrame } from '../src/core';

/** Deterministic fake audio by frame index: a 120 BPM kick on low, wobbling mid, hats on high. */
export function fakeFeatures(frameIndex: number, fps: number): FeatureFrame {
  const t = frameIndex / fps;
  const beat = (t * 2) % 1;
  const kick = Math.exp(-beat * 8);
  return {
    low: kick,
    mid: 0.5 + 0.5 * Math.sin(t * 1.3),
    high: Math.exp(-((t * 4) % 1) * 12),
    onset: beat < 1 / (2 * 0.5 * fps) ? 1 : kick * 0.3,
    loudness: 0.4 + 0.4 * kick,
  };
}
