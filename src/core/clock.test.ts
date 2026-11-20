import { describe, expect, it } from 'vitest';
import {
  frameCountForSamples,
  frameToSample,
  frameToTimestampUs,
  makeFrameClock,
  sampleToFrame,
} from './clock';

describe('FrameClock', () => {
  it('derives timeSec', () => {
    expect(makeFrameClock(90, 30).timeSec).toBe(3);
  });

  it('rejects non-integer inputs', () => {
    expect(() => makeFrameClock(1.5, 30)).toThrow(RangeError);
    expect(() => makeFrameClock(0, 29.97)).toThrow(RangeError);
  });

  it('frame <-> sample is exact over a 7 minute song', () => {
    for (const sr of [44_100, 48_000]) {
      for (const fps of [30, 60]) {
        const frames = 7 * 60 * fps;
        // Sample at the start of the last frame equals the exact rational value.
        expect(frameToSample(frames, fps, sr)).toBe((7 * 60 * sr));
        for (let f = 0; f <= frames; f += 997) {
          const s = frameToSample(f, fps, sr);
          expect(sampleToFrame(s, fps, sr)).toBe(f);
          if (s > 0) expect(sampleToFrame(s - 1, fps, sr)).toBe(f - 1);
        }
      }
    }
  });

  it('flash/click at 5.000 s land on the same frame', () => {
    expect(sampleToFrame(5 * 44_100, 60, 44_100)).toBe(300);
    expect(sampleToFrame(5 * 48_000, 30, 48_000)).toBe(150);
  });

  it('frame count is ceil(duration * fps)', () => {
    expect(frameCountForSamples(44_100 * 10, 60, 44_100)).toBe(600);
    expect(frameCountForSamples(44_100 * 10 + 1, 60, 44_100)).toBe(601);
    expect(frameCountForSamples(0, 60, 44_100)).toBe(0);
  });

  it('timestamps are rounded microseconds and monotonic', () => {
    expect(frameToTimestampUs(1, 60)).toBe(16_667);
    expect(frameToTimestampUs(2, 60)).toBe(33_333);
    expect(frameToTimestampUs(60, 60)).toBe(1_000_000);
    let prev = -1;
    for (let f = 0; f < 21_600; f++) {
      const t = frameToTimestampUs(f, 60);
      expect(t).toBeGreaterThan(prev);
      prev = t;
    }
  });
});
