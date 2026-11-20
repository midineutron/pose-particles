import type { FrameClock } from './clock';

/**
 * Musical time for tempo-synced effects only (visuals are driven by audio
 * features, not a beat grid). Offline: manual BPM + downbeat offset. Live:
 * smoothed MIDI clock + downbeat reset key. Both produce this same shape.
 */
export interface MusicalTime {
  /** Current tempo estimate in beats per minute. */
  readonly bpm: number;
  /** Absolute beats since the downbeat reference (float, may be negative before it). */
  readonly beat: number;
  /** Integer bar index: floor(beat / beatsPerBar). */
  readonly bar: number;
  /** Fractional position within the current beat, 0..1 (exclusive of 1). */
  readonly beatPhase: number;
  /** Fractional position within the current bar, 0..1 (exclusive of 1). */
  readonly barPhase: number;
  /** Beats per bar (4 in v1). */
  readonly beatsPerBar: number;
  /**
   * 'ok' = locked; 'holding' = live clock dropped out, last BPM is being held
   * (UI should warn); 'none' = no tempo source configured.
   */
  readonly status: 'ok' | 'holding' | 'none';
}

/**
 * Queried exactly once per output frame, in increasing frameIndex order.
 * Offline implementations must be pure functions of the clock. Live
 * implementations may use the latest MIDI state but must guarantee that
 * `beat` never decreases between consecutive calls (criterion 10), except
 * through an explicit downbeat reset (criterion 11).
 */
export interface MusicalTimeSource {
  at(clock: FrameClock): MusicalTime;
}

/** Build a MusicalTime from absolute beats, deriving bar and phases. */
export function musicalTimeFromBeat(
  beat: number,
  bpm: number,
  beatsPerBar: number,
  status: MusicalTime['status'] = 'ok',
): MusicalTime {
  const bar = Math.floor(beat / beatsPerBar);
  const beatPhase = beat - Math.floor(beat);
  const barPhase = (beat - bar * beatsPerBar) / beatsPerBar;
  return { bpm, beat, bar, beatPhase, barPhase, beatsPerBar, status };
}

/** Neutral value when no tempo source exists. */
export const NO_MUSICAL_TIME: MusicalTime = Object.freeze(musicalTimeFromBeat(0, 120, 4, 'none'));

/** Numeric keys of MusicalTime that may be used as mapping sources. */
export const MUSICAL_KEYS = ['beatPhase', 'barPhase'] as const;
export type MusicalKey = (typeof MUSICAL_KEYS)[number];
