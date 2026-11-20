/**
 * Pure MIDI clock tempo/phase estimator, fed 0xF8 tick timestamps (ms, the
 * Web MIDI event.timeStamp domain) and queried with a "now" in the same
 * domain. No Web MIDI, no clock reads: unit-testable with synthetic ticks.
 *
 * Tempo: least-squares line fit of tick time vs tick index over a sliding
 * window of the last `windowTicks` ticks (default 96 = 4 beats). The slope is
 * ms per tick, bpm = 60000 / (24 * slope). Averaging over many ticks cancels
 * per-tick jitter that makes the instantaneous interval useless (+/-2 ms
 * jitter on a 20.8 ms interval is +/-10 % BPM).
 *
 * Drift detection: each new tick is compared with the fit's prediction. If
 * `driftTicks` (3) consecutive residuals exceed the threshold with the same
 * sign (threshold = max(minDriftMs, 4 x RMS fit residual)), the tempo changed:
 * the window is cut to the most recent ticks so the fit re-converges at the
 * new tempo instead of averaging old and new for 4 beats.
 *
 * Phase: the fit maps any time to a fractional tick index, so raw beat =
 * index / 24 - offset. The output beat is a predictor-corrector: advance by
 * the current bpm over the elapsed time, then pull a fraction (`phaseGain`)
 * of the error toward the raw beat, and never go below the previous output.
 * So phase is smooth and monotonic even when the fit updates (criterion 10).
 *
 * Dropout: no tick for > `dropoutMs` (500) -> status 'holding', bpm held and
 * beat keeps advancing at the held tempo. When ticks resume, their index
 * continues from the held extrapolation (so phase does not jump) and the
 * window restarts; the held slope is kept until 24 new ticks (one beat) are in.
 *
 * Downbeat reset: `resetDownbeat()` makes the next `query()` return beat 0
 * (barPhase 0) and counts on from there (criterion 11).
 */
import { musicalTimeFromBeat } from '../core/musical';
import type { MusicalTime } from '../core/musical';

export const MIDI_PPQN = 24;

export interface MidiTrackerOptions {
  readonly beatsPerBar?: number;
  readonly windowTicks?: number;
  /** Ticks needed before the estimate is reported (status 'ok'). */
  readonly minTicks?: number;
  readonly dropoutMs?: number;
  readonly minDriftMs?: number;
  readonly driftTicks?: number;
  /** Ticks kept after a detected tempo change. */
  readonly keepOnDrift?: number;
  /** Fraction of the phase error corrected per query (0..1). */
  readonly phaseGain?: number;
  /** BPM reported before lock. */
  readonly defaultBpm?: number;
}

export interface MidiTrackerState {
  readonly status: MusicalTime['status'];
  /** True while holding through a dropout (UI should warn). */
  readonly warning: boolean;
  readonly bpm: number;
  readonly locked: boolean;
  readonly ticks: number;
  readonly lastTickMs: number | null;
  /** Tempo changes detected so far. */
  readonly drifts: number;
}

export class MidiClockTracker {
  readonly beatsPerBar: number;
  private readonly opt: Required<Omit<MidiTrackerOptions, 'beatsPerBar'>>;
  // Window of (tick index, time) pairs.
  private idx: number[] = [];
  private time: number[] = [];
  private lastIdx = -1;
  private lastTick: number | null = null;
  private totalTicks = 0;
  private a = 0; // fit intercept: time at index 0, ms
  private b = 0; // fit slope: ms per tick
  private rms = 0;
  private fitValid = false;
  private heldB = 0;
  private driftRun = 0;
  private driftSign = 0;
  private driftCount = 0;
  private out: number | null = null;
  private lastQuery = 0;
  private beatOffset = 0;
  private pendingReset = false;
  private holdUntil = 0;

  constructor(opts: MidiTrackerOptions = {}) {
    this.beatsPerBar = opts.beatsPerBar ?? 4;
    this.opt = {
      windowTicks: opts.windowTicks ?? 96,
      minTicks: opts.minTicks ?? 6,
      dropoutMs: opts.dropoutMs ?? 500,
      minDriftMs: opts.minDriftMs ?? 2.5,
      driftTicks: opts.driftTicks ?? 3,
      keepOnDrift: opts.keepOnDrift ?? 4,
      phaseGain: opts.phaseGain ?? 0.15,
      defaultBpm: opts.defaultBpm ?? 120,
    };
  }

  get bpm(): number {
    const b = this.fitValid ? this.b : this.heldB;
    return b > 0 ? 60_000 / (MIDI_PPQN * b) : this.opt.defaultBpm;
  }

  /** Feed one 0xF8 tick. Timestamps must be non-decreasing. */
  tick(tMs: number): void {
    this.totalTicks++;
    if (this.lastTick !== null && tMs - this.lastTick > this.opt.dropoutMs) {
      // Resume after dropout: continue the index from the held extrapolation.
      const b = this.fitValid ? this.b : this.heldB;
      const gap = b > 0 ? Math.max(1, Math.round((tMs - this.lastTick) / b)) : 1;
      this.lastIdx += gap;
      if (this.fitValid) this.heldB = this.b;
      // Re-anchor the intercept so the held line passes through the resumed tick.
      if (b > 0) {
        this.a = tMs - this.lastIdx * b;
        this.holdUntil = MIDI_PPQN;
      }
      this.idx = [];
      this.time = [];
    } else {
      this.lastIdx++;
      if (this.fitValid) this.checkDrift(tMs);
    }
    this.lastTick = tMs;
    this.idx.push(this.lastIdx);
    this.time.push(tMs);
    if (this.idx.length > this.opt.windowTicks) {
      this.idx.shift();
      this.time.shift();
    }
    this.fit();
  }

  private checkDrift(tMs: number): void {
    const r = tMs - (this.a + this.b * this.lastIdx);
    const thr = Math.max(this.opt.minDriftMs, 4 * this.rms);
    const s = Math.sign(r);
    if (Math.abs(r) > thr && (this.driftRun === 0 || s === this.driftSign)) {
      this.driftRun++;
      this.driftSign = s;
      if (this.driftRun >= this.opt.driftTicks) {
        const keep = this.opt.keepOnDrift - 1; // plus the tick being added
        this.idx = this.idx.slice(-keep);
        this.time = this.time.slice(-keep);
        this.driftRun = 0;
        this.driftCount++;
      }
    } else {
      this.driftRun = 0;
    }
  }

  private fit(): void {
    const n = this.idx.length;
    if (n < 2) return;
    let mx = 0;
    let my = 0;
    for (let i = 0; i < n; i++) {
      mx += this.idx[i]!;
      my += this.time[i]!;
    }
    mx /= n;
    my /= n;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
      const dx = this.idx[i]! - mx;
      sxx += dx * dx;
      sxy += dx * (this.time[i]! - my);
    }
    const b = sxy / sxx;
    if (!(b > 0)) return;
    // Right after a dropout, keep the held slope until the new window is long enough to trust.
    if (n < this.holdUntil) {
      this.b = this.heldB;
      this.a = my - this.heldB * mx;
      this.fitValid = true;
      return;
    }
    this.holdUntil = 0;
    this.b = b;
    this.a = my - b * mx;
    let ss = 0;
    for (let i = 0; i < n; i++) {
      const e = this.time[i]! - (this.a + b * this.idx[i]!);
      ss += e * e;
    }
    this.rms = Math.sqrt(ss / n);
    this.fitValid = this.totalTicks >= this.opt.minTicks;
    if (this.fitValid) this.heldB = b;
  }

  /** Request a downbeat: the next query returns beat 0 (barPhase 0). */
  resetDownbeat(): void {
    this.pendingReset = true;
  }

  state(nowMs: number): MidiTrackerState {
    const status = this.status(nowMs);
    return {
      status,
      warning: status === 'holding',
      bpm: this.bpm,
      locked: this.fitValid,
      ticks: this.totalTicks,
      lastTickMs: this.lastTick,
      drifts: this.driftCount,
    };
  }

  private status(nowMs: number): MusicalTime['status'] {
    if (!this.fitValid || this.lastTick === null) return 'none';
    return nowMs - this.lastTick > this.opt.dropoutMs ? 'holding' : 'ok';
  }

  /** Musical time at `nowMs`. Call once per rendered frame with non-decreasing times. */
  query(nowMs: number): MusicalTime {
    const status = this.status(nowMs);
    const bpm = this.bpm;
    if (status === 'none') {
      if (this.pendingReset) {
        this.pendingReset = false;
        this.out = null;
      }
      return musicalTimeFromBeat(this.out ?? 0, bpm, this.beatsPerBar, 'none');
    }
    const absBeat = (nowMs - this.a) / this.b / MIDI_PPQN;
    if (this.pendingReset) {
      this.pendingReset = false;
      this.beatOffset = absBeat;
      this.out = 0;
      this.lastQuery = nowMs;
      return musicalTimeFromBeat(0, bpm, this.beatsPerBar, status);
    }
    const raw = absBeat - this.beatOffset;
    if (this.out === null) {
      this.out = raw;
    } else {
      const dt = Math.max(0, nowMs - this.lastQuery);
      const pred = this.out + (dt * bpm) / 60_000;
      const err = raw - pred;
      // Far ahead (e.g. first lock after a long gap): jump forward; never backward.
      const next = err > 1 ? raw : pred + this.opt.phaseGain * err;
      this.out = Math.max(this.out, next);
    }
    this.lastQuery = nowMs;
    return musicalTimeFromBeat(this.out, bpm, this.beatsPerBar, status);
  }
}
