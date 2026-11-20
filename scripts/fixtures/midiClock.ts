/**
 * Synthetic MIDI clock (0xF8, 24 PPQN) tick timestamps for unit tests of the
 * live MusicalTimeSource (criteria 10 and 11). Timestamps are milliseconds in
 * the same domain as Web MIDI MIDIMessageEvent.timeStamp.
 */
import { Rng } from '../../src/core/rng';

export const MIDI_PPQN = 24;
export const MIDI_CLOCK_BYTE = 0xf8;

export interface TempoSegment {
  readonly bpm: number;
  readonly durationSec: number;
}

export interface MidiClockOptions {
  readonly segments: readonly TempoSegment[];
  /** Timestamp of the first tick, ms. Default 0. */
  readonly startMs?: number;
  /** Uniform jitter amplitude in ms (each tick moved by up to +/- jitterMs). Default 0. */
  readonly jitterMs?: number;
  /** Seed for jitter. Default 1. */
  readonly seed?: number;
  /** Ticks whose ideal time falls in [startMs, endMs) are dropped (clock dropout). */
  readonly dropouts?: readonly { readonly startMs: number; readonly endMs: number }[];
}

/**
 * Tick timestamps, strictly increasing. Ideal tick times are computed from each
 * segment start (no accumulated drift); a tempo change takes effect at the
 * segment boundary. Jitter never reorders ticks.
 */
export function generateMidiClock(opts: MidiClockOptions): number[] {
  const rng = new Rng(opts.seed ?? 1);
  const jitter = opts.jitterMs ?? 0;
  const dropouts = opts.dropouts ?? [];
  const ticks: number[] = [];
  let segStart = opts.startMs ?? 0;
  let prev = -Infinity;
  for (const seg of opts.segments) {
    const intervalMs = 60_000 / (seg.bpm * MIDI_PPQN);
    const segEnd = segStart + seg.durationSec * 1000;
    for (let k = 0; ; k++) {
      const ideal = segStart + k * intervalMs;
      if (ideal >= segEnd - 1e-9) break;
      // Always draw so jitter is independent of dropouts.
      const offset = jitter > 0 ? (rng.next() * 2 - 1) * jitter : 0;
      if (dropouts.some((d) => ideal >= d.startMs && ideal < d.endMs)) continue;
      const t = Math.max(ideal + offset, prev + 1e-3);
      ticks.push(t);
      prev = t;
    }
    segStart = segEnd;
  }
  return ticks;
}

/** Criterion 10 fixture: 120 BPM, then a step to 130 BPM at `stepAtSec`. */
export function tempoStepFixture(opts: { stepAtSec?: number; afterSec?: number; jitterMs?: number; seed?: number } = {}): {
  ticks: number[];
  stepAtMs: number;
} {
  const stepAtSec = opts.stepAtSec ?? 10;
  const ticks = generateMidiClock({
    segments: [
      { bpm: 120, durationSec: stepAtSec },
      { bpm: 130, durationSec: opts.afterSec ?? 10 },
    ],
    jitterMs: opts.jitterMs ?? 0,
    seed: opts.seed ?? 1,
  });
  return { ticks, stepAtMs: stepAtSec * 1000 };
}
