import type { FrameClock } from './clock';

/** Audio features for one output frame. Every field is normalized to 0..1. */
export interface FeatureFrame {
  /** Low band energy. */
  readonly low: number;
  /** Mid band energy. */
  readonly mid: number;
  /** High band energy. */
  readonly high: number;
  /** Onset strength; spikes toward 1 on transients and decays. */
  readonly onset: number;
  /** Overall loudness. */
  readonly loudness: number;
}

export const FEATURE_KEYS = ['low', 'mid', 'high', 'onset', 'loudness'] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

export const ZERO_FEATURES: FeatureFrame = Object.freeze({ low: 0, mid: 0, high: 0, onset: 0, loudness: 0 });

/**
 * Per-frame audio features.
 * - Offline: pure lookup by clock time into the whole-song pre-pass (percentile
 *   normalized, look-ahead smoothed). Same clock -> same value, always.
 * - Live: returns the latest causal value (rolling auto-gain) and may ignore the clock.
 * - Preview: offline pre-pass looked up by the playing audio position; build the
 *   clock with sampleToFrame(audioSample, fps, sampleRate).
 */
export interface FeatureSource {
  at(clock: FrameClock): FeatureFrame;
}
