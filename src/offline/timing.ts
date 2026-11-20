/**
 * Output time -> source video time mapping (pure, integer microseconds).
 *
 * A/V offset convention: `avOffsetUs` > 0 delays the video relative to the
 * song (the video's first frame appears avOffsetUs after song start);
 * < 0 advances it. Source time for output frame f is
 *   frameToTimestampUs(f, fps) - avOffsetUs.
 */
import { frameToTimestampUs } from '../core';

export type VideoEndMode = 'hold' | 'loop';

/** Source-video time in microseconds for an output frame (may be negative = before the video). */
export function sourceTimeUs(frameIndex: number, fps: number, avOffsetUs: number): number {
  if (!Number.isSafeInteger(avOffsetUs)) throw new RangeError(`avOffsetUs must be an integer, got ${avOffsetUs}`);
  return frameToTimestampUs(frameIndex, fps) - avOffsetUs;
}

/** Offset in ms (UI) -> integer microseconds. */
export function offsetMsToUs(ms: number): number {
  return Math.round(ms * 1000);
}

export interface LoopPosition {
  /** Loop iteration (0 for the first pass). */
  readonly cycle: number;
  /** Time inside the video, in [firstUs, firstUs + durationUs). */
  readonly timeUs: number;
}

/**
 * Where `tUs` falls inside a looping video spanning [firstUs, firstUs + durationUs).
 * Returns null before the video starts (no body before video start, even when looping).
 */
export function loopPosition(tUs: number, firstUs: number, durationUs: number): LoopPosition | null {
  if (tUs < firstUs) return null;
  if (!(durationUs > 0)) return { cycle: 0, timeUs: firstUs };
  const rel = tUs - firstUs;
  const cycle = Math.floor(rel / durationUs);
  return { cycle, timeUs: firstUs + (rel - cycle * durationUs) };
}

/** Seconds (mediabunny) -> integer microseconds. */
export function secToUs(sec: number): number {
  return Math.round(sec * 1_000_000);
}
