/**
 * Frame clock and exact frame <-> audio sample conversion.
 *
 * All conversions use integer arithmetic on safe integers. With fps <= 240 and
 * sampleRate <= 192000, `frame * sampleRate` stays far below 2^53 for any
 * realistic song length, so results are exact (no float drift over hours).
 */

/** Immutable per-frame time. The only notion of "now" the simulation may read. */
export interface FrameClock {
  /** Output frame index, 0-based, integer. */
  readonly frameIndex: number;
  /** Output frame rate, positive integer (30 or 60 in v1). */
  readonly fps: number;
  /** Derived: frameIndex / fps. For display and continuous effects only; never accumulate it. */
  readonly timeSec: number;
}

function assertInt(name: string, v: number, min: number): void {
  if (!Number.isSafeInteger(v) || v < min) {
    throw new RangeError(`${name} must be a safe integer >= ${min}, got ${v}`);
  }
}

/** Build a FrameClock. Throws on non-integer frameIndex or fps. */
export function makeFrameClock(frameIndex: number, fps: number): FrameClock {
  assertInt('frameIndex', frameIndex, 0);
  assertInt('fps', fps, 1);
  return { frameIndex, fps, timeSec: frameIndex / fps };
}

/** floor(a / b) for non-negative safe integers, without float division error. */
function idiv(a: number, b: number): number {
  return (a - (a % b)) / b;
}

/** ceil(a / b) for non-negative safe integers. */
function cdiv(a: number, b: number): number {
  return idiv(a + b - 1, b);
}

/** First audio sample index covered by `frameIndex` (floor(frame * sr / fps)). */
export function frameToSample(frameIndex: number, fps: number, sampleRate: number): number {
  assertInt('frameIndex', frameIndex, 0);
  assertInt('fps', fps, 1);
  assertInt('sampleRate', sampleRate, 1);
  return idiv(frameIndex * sampleRate, fps);
}

/** The frame whose interval [start, nextStart) contains `sampleIndex` (floor(sample * fps / sr)). */
export function sampleToFrame(sampleIndex: number, fps: number, sampleRate: number): number {
  assertInt('sampleIndex', sampleIndex, 0);
  assertInt('fps', fps, 1);
  assertInt('sampleRate', sampleRate, 1);
  return idiv(sampleIndex * fps, sampleRate);
}

/** Total output frames for an audio buffer: ceil(sampleCount * fps / sampleRate). Acceptance criterion 2. */
export function frameCountForSamples(sampleCount: number, fps: number, sampleRate: number): number {
  assertInt('sampleCount', sampleCount, 0);
  assertInt('fps', fps, 1);
  assertInt('sampleRate', sampleRate, 1);
  return cdiv(sampleCount * fps, sampleRate);
}

/**
 * Presentation timestamp in integer microseconds for WebCodecs / muxing.
 * Rounded to nearest; monotonic and deterministic for integer fps.
 */
export function frameToTimestampUs(frameIndex: number, fps: number): number {
  assertInt('frameIndex', frameIndex, 0);
  assertInt('fps', fps, 1);
  return idiv(frameIndex * 2_000_000 + fps, 2 * fps);
}

/** Duration of one frame in integer microseconds (rounded to nearest). */
export function frameDurationUs(fps: number): number {
  return frameToTimestampUs(1, fps);
}
