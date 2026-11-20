/**
 * Offline musical time: constant manual BPM + downbeat offset. Pure function
 * of the FrameClock (no state), so any frame can be queried in any order.
 */
import type { FrameClock } from '../core/clock';
import { musicalTimeFromBeat } from '../core/musical';
import type { MusicalTime, MusicalTimeSource } from '../core/musical';

export class OfflineMusicalTimeSource implements MusicalTimeSource {
  /**
   * @param bpm tempo, > 0
   * @param downbeatOffsetMs song time of the first downbeat (beat 0, barPhase 0); beats before it are negative
   * @param beatsPerBar default 4
   */
  constructor(
    readonly bpm: number,
    readonly downbeatOffsetMs = 0,
    readonly beatsPerBar = 4,
  ) {
    if (!(bpm > 0) || !Number.isFinite(bpm)) throw new RangeError(`bpm must be > 0, got ${bpm}`);
    if (!Number.isInteger(beatsPerBar) || beatsPerBar < 1) throw new RangeError(`beatsPerBar must be a positive integer`);
  }

  /** Beats since the downbeat at a frame: (frame / fps - offset) * bpm / 60, with one division (no accumulation). */
  beatAt(frameIndex: number, fps: number): number {
    return ((frameIndex * 1000 - this.downbeatOffsetMs * fps) * this.bpm) / (60_000 * fps);
  }

  at(clock: FrameClock): MusicalTime {
    return musicalTimeFromBeat(this.beatAt(clock.frameIndex, clock.fps), this.bpm, this.beatsPerBar, 'ok');
  }
}
