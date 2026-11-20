import { describe, expect, it } from 'vitest';
import { generateMidiClock, tempoStepFixture } from '../../scripts/fixtures/midiClock';
import { MIDI_PPQN, MidiClockTracker } from '../../src/time/midiTracker';
import type { MusicalTime } from '../../src/core/musical';

/** Anything fed tick timestamps and queried once per frame. */
interface Estimator {
  tick(tMs: number): void;
  query(nowMs: number): MusicalTime;
}

/**
 * Known-bad estimator for the teeth check: BPM from the latest raw tick
 * interval, beat = tick count / 24 extrapolated with that interval.
 */
class NaiveEstimator implements Estimator {
  private last: number | null = null;
  private interval = 60_000 / (120 * MIDI_PPQN);
  private count = -1;
  tick(t: number): void {
    if (this.last !== null) this.interval = t - this.last;
    this.last = t;
    this.count++;
  }
  query(now: number): MusicalTime {
    const bpm = 60_000 / (MIDI_PPQN * this.interval);
    const beat = this.last === null ? 0 : (this.count + Math.min(1, (now - this.last) / this.interval)) / MIDI_PPQN;
    return { bpm, beat, bar: Math.floor(beat / 4), beatPhase: beat % 1, barPhase: (beat % 4) / 4, beatsPerBar: 4, status: 'ok' };
  }
}

interface Sample {
  t: number;
  m: MusicalTime;
}

/** Drive an estimator at `fps` queries per second, delivering every tick with timestamp <= query time first. */
function run(est: Estimator, ticks: readonly number[], endMs: number, fps = 60, onFrame?: (f: number, t: number) => void): Sample[] {
  const out: Sample[] = [];
  let i = 0;
  for (let f = 0; ; f++) {
    const t = (f * 1000) / fps;
    if (t > endMs) break;
    while (i < ticks.length && ticks[i]! <= t) est.tick(ticks[i++]!);
    onFrame?.(f, t);
    out.push({ t, m: est.query(t) });
  }
  return out;
}

const TOL = 0.5;

/** Criterion 10 checks. Returns the measured settle time (ms after the step) and failures. */
function criterion10(est: Estimator, jitterMs: number, seed: number): { settleMs: number; failures: string[] } {
  const { ticks, stepAtMs } = tempoStepFixture({ stepAtSec: 10, afterSec: 10, jitterMs, seed });
  const s = run(est, ticks, 20_000);
  const failures: string[] = [];
  for (const { t, m } of s) {
    if (t >= 2000 && t < stepAtMs && Math.abs(m.bpm - 120) > TOL) {
      failures.push(`steady 120: bpm ${m.bpm.toFixed(2)} at ${t.toFixed(0)} ms`);
      break;
    }
  }
  let settleAt = stepAtMs;
  for (const { t, m } of s) if (t >= stepAtMs && Math.abs(m.bpm - 130) > TOL) settleAt = t;
  const settleMs = settleAt - stepAtMs;
  if (settleMs > 2000) failures.push(`step to 130 settled after ${settleMs.toFixed(0)} ms`);
  for (let k = 1; k < s.length; k++) {
    if (s[k]!.m.beat < s[k - 1]!.m.beat) {
      failures.push(`beat went backwards at ${s[k]!.t.toFixed(0)} ms`);
      break;
    }
  }
  return { settleMs, failures };
}

describe('MIDI clock tracker, criterion 10', () => {
  it.each([
    [0, 1],
    [1, 2],
    [2, 3],
    [2, 99],
    [3, 4],
  ])('jitter +/-%i ms (seed %i): 120 within 0.5 BPM, 130 settles within 2 s, phase monotonic', (jitter, seed) => {
    const r = criterion10(new MidiClockTracker(), jitter, seed);
    console.log(`jitter ${jitter} ms seed ${seed}: settle ${r.settleMs.toFixed(0)} ms`);
    expect(r.failures).toEqual([]);
  });

  it('teeth: the naive instantaneous-interval estimator fails the same check', () => {
    const r = criterion10(new NaiveEstimator(), 2, 3);
    expect(r.failures.length).toBeGreaterThan(0);
    expect(r.failures.some((f) => f.startsWith('steady 120'))).toBe(true);
  });

  it('phase tracks the clock: beat matches ticks / 24 at steady tempo', () => {
    const ticks = generateMidiClock({ segments: [{ bpm: 120, durationSec: 10 }], jitterMs: 1, seed: 5 });
    const s = run(new MidiClockTracker(), ticks, 9_000);
    const last = s[s.length - 1]!;
    // Tick 0 is beat 0 at t = 0; 120 BPM -> 2 beats per second.
    expect(Math.abs(last.m.beat - last.t / 500)).toBeLessThan(0.02);
    expect(last.m.status).toBe('ok');
  });
});

describe('MIDI clock tracker, dropout', () => {
  it('holds last BPM with status holding + warning after 500 ms without ticks, and resumes in phase', () => {
    const ticks = generateMidiClock({
      segments: [{ bpm: 120, durationSec: 12 }],
      jitterMs: 1,
      seed: 8,
      dropouts: [{ startMs: 5000, endMs: 7000 }],
    });
    const tr = new MidiClockTracker();
    let warnAt6s = false;
    const s = run(tr, ticks, 12_000, 60, (f, t) => {
      if (f === 360) warnAt6s = tr.state(t).warning;
    });
    const at = (ms: number) => s.find((x) => x.t >= ms)!.m;
    expect(at(5400).status).toBe('ok');
    const held = at(6000);
    expect(held.status).toBe('holding');
    expect(Math.abs(held.bpm - 120)).toBeLessThan(TOL);
    expect(warnAt6s).toBe(true);
    // Beat keeps advancing at the held tempo during the dropout.
    expect(Math.abs(held.beat - 12)).toBeLessThan(0.05);
    expect(at(7200).status).toBe('ok');
    for (let k = 1; k < s.length; k++) expect(s[k]!.m.beat).toBeGreaterThanOrEqual(s[k - 1]!.m.beat);
    const end = s[s.length - 1]!;
    expect(Math.abs(end.m.beat - end.t / 500)).toBeLessThan(0.05);
    expect(Math.abs(end.m.bpm - 120)).toBeLessThan(TOL);
  });

  it('reports none before lock', () => {
    const tr = new MidiClockTracker();
    expect(tr.query(0).status).toBe('none');
    tr.tick(0);
    expect(tr.query(1).status).toBe('none');
  });
});

describe('downbeat reset, criterion 11', () => {
  it('sets barPhase (and beat) to 0 on the next queried frame, then counts on monotonically', () => {
    const ticks = generateMidiClock({ segments: [{ bpm: 120, durationSec: 10 }], jitterMs: 1, seed: 6 });
    const tr = new MidiClockTracker();
    const resetFrame = 200; // pressed between frame 199 and 200 (~3.3 s, mid-bar)
    const s = run(tr, ticks, 8_000, 60, (f) => {
      if (f === resetFrame) tr.resetDownbeat();
    });
    expect(s[resetFrame - 1]!.m.barPhase).toBeGreaterThan(0.1);
    const r = s[resetFrame]!.m;
    expect(r.barPhase).toBe(0);
    expect(r.beat).toBe(0);
    expect(r.bar).toBe(0);
    for (let k = resetFrame + 1; k < s.length; k++) expect(s[k]!.m.beat).toBeGreaterThanOrEqual(s[k - 1]!.m.beat);
    // One second after the reset, 2 beats have elapsed at 120 BPM.
    expect(Math.abs(s[resetFrame + 60]!.m.beat - 2)).toBeLessThan(0.02);
  });

  it('teeth: without the reset barPhase at that frame is not 0', () => {
    const ticks = generateMidiClock({ segments: [{ bpm: 120, durationSec: 10 }], jitterMs: 1, seed: 6 });
    const s = run(new MidiClockTracker(), ticks, 4_000);
    expect(s[200]!.m.barPhase).not.toBe(0);
  });
});
