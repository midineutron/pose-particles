import { describe, expect, it } from 'vitest';
import { MIDI_PPQN, generateMidiClock, tempoStepFixture } from './midiClock';

describe('generateMidiClock', () => {
  it('emits 24 PPQN at the given tempo with no drift', () => {
    const ticks = generateMidiClock({ segments: [{ bpm: 120, durationSec: 60 }] });
    expect(ticks).toHaveLength(120 * MIDI_PPQN);
    expect(ticks[1]! - ticks[0]!).toBeCloseTo(500 / 24, 9);
    expect(ticks[ticks.length - 1]).toBeCloseTo((120 * 24 - 1) * (500 / 24), 6);
  });

  it('steps tempo at the segment boundary', () => {
    const { ticks, stepAtMs } = tempoStepFixture();
    const after = ticks.filter((t) => t >= stepAtMs);
    expect(after[0]).toBeCloseTo(stepAtMs, 6);
    expect(after[1]! - after[0]!).toBeCloseTo(60_000 / (130 * 24), 9);
  });

  it('jitter is bounded, seeded and never reorders', () => {
    const a = generateMidiClock({ segments: [{ bpm: 120, durationSec: 10 }], jitterMs: 2, seed: 5 });
    const b = generateMidiClock({ segments: [{ bpm: 120, durationSec: 10 }], jitterMs: 2, seed: 5 });
    expect(a).toEqual(b);
    a.forEach((t, i) => {
      expect(Math.abs(t - i * (500 / 24))).toBeLessThanOrEqual(2);
      if (i > 0) expect(t).toBeGreaterThan(a[i - 1]!);
    });
  });

  it('drops ticks inside dropouts', () => {
    const ticks = generateMidiClock({ segments: [{ bpm: 120, durationSec: 4 }], dropouts: [{ startMs: 1000, endMs: 2000 }] });
    expect(ticks.some((t) => t >= 1000 && t < 2000)).toBe(false);
    expect(ticks).toHaveLength(4 * 2 * 24 - 2 * 24);
  });
});
