import { describe, expect, it } from 'vitest';
import { makeFrameClock } from '../../src/core/clock';
import { OfflineMusicalTimeSource } from '../../src/time/offline';

describe('OfflineMusicalTimeSource', () => {
  it('is exact at 120 BPM: one beat per 0.5 s, bars of 4', () => {
    const src = new OfflineMusicalTimeSource(120, 0, 4);
    expect(src.at(makeFrameClock(0, 60)).beat).toBe(0);
    expect(src.at(makeFrameClock(30, 60)).beat).toBe(1);
    const m = src.at(makeFrameClock(120, 60));
    expect(m.beat).toBe(4);
    expect(m.bar).toBe(1);
    expect(m.barPhase).toBe(0);
    expect(m.status).toBe('ok');
  });

  it('applies the downbeat offset (negative beats before it)', () => {
    const src = new OfflineMusicalTimeSource(120, 250, 4);
    expect(src.at(makeFrameClock(0, 60)).beat).toBe(-0.5);
    expect(src.at(makeFrameClock(15, 60)).beat).toBe(0);
    expect(src.at(makeFrameClock(15, 60)).barPhase).toBe(0);
    expect(src.at(makeFrameClock(0, 60)).barPhase).toBeCloseTo(0.875, 12);
  });

  it('does not drift over 6 minutes and is a pure function of the clock', () => {
    const src = new OfflineMusicalTimeSource(128, 0, 4);
    const fps = 60;
    const last = 360 * fps;
    // 360 s at 128 BPM = 768 beats exactly.
    expect(src.at(makeFrameClock(last, fps)).beat).toBe(768);
    let prev = -Infinity;
    for (let f = 0; f <= last; f++) {
      const b = src.at(makeFrameClock(f, fps)).beat;
      expect(b).toBeGreaterThan(prev);
      prev = b;
    }
    expect(src.at(makeFrameClock(1234, fps))).toEqual(src.at(makeFrameClock(1234, fps)));
  });
});
