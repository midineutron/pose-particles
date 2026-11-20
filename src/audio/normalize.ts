/**
 * Normalization and smoothing of raw features (dsp.ts) into 0..1 FeatureFrames.
 *
 * Offline (whole track): each feature maps [lo, hi] -> [0, 1], clamped, where
 *   dB features (low, mid, high, loudness): lo = 5th percentile, hi = 95th percentile
 *   onset (flux >= 0):                      lo = 0,              hi = 98th percentile
 * and hi is raised to at least lo + minRange so near-constant input (silence,
 * a lone click) is not blown up to full scale.
 * Smoothing (look-ahead): bands and loudness get a zero-phase forward-backward
 * one-pole (tau 30 ms per pass); onset gets instant attack + exponential
 * release (tau 150 ms) so its peak stays exactly on the transient frame.
 *
 * Live (rolling auto-gain): the same percentiles over the last 20 s of raw
 * values, recomputed every 0.25 s; causal attack/release smoothing.
 */
import { RAW_FEATURE_COUNT, RAW_ONSET } from './dsp';

export interface NormSpec {
  readonly loPct: number;
  readonly hiPct: number;
  /** Fixed lower bound instead of a percentile (onset flux is >= 0). */
  readonly loFixed?: number;
  readonly minRange: number;
}

/** Per raw feature index (low, mid, high, onset, loudness). */
export const NORM_SPECS: readonly NormSpec[] = [
  { loPct: 5, hiPct: 95, minRange: 6 },
  { loPct: 5, hiPct: 95, minRange: 6 },
  { loPct: 5, hiPct: 95, minRange: 6 },
  { loPct: 0, hiPct: 98, loFixed: 0, minRange: 0.02 },
  { loPct: 5, hiPct: 95, minRange: 6 },
];

export const SMOOTH_TAU_SEC = 0.03;
export const ONSET_RELEASE_SEC = 0.15;
export const LIVE_ATTACK_SEC = 0.01;
export const LIVE_RELEASE_SEC = 0.08;
export const AUTO_GAIN_WINDOW_SEC = 20;
export const AUTO_GAIN_UPDATE_SEC = 0.25;

/** Linear-interpolated percentile of an ascending-sorted array. */
export function percentileSorted(sorted: ArrayLike<number>, pct: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const pos = (Math.min(100, Math.max(0, pct)) / 100) * (n - 1);
  const i = Math.floor(pos);
  const frac = pos - i;
  const a = sorted[i]!;
  return i + 1 < n ? a + (sorted[i + 1]! - a) * frac : a;
}

export interface Range {
  readonly lo: number;
  readonly hi: number;
}

/** [lo, hi] for one feature from its sorted values. */
export function rangeFor(sorted: ArrayLike<number>, spec: NormSpec): Range {
  const lo = spec.loFixed ?? percentileSorted(sorted, spec.loPct);
  const hi = Math.max(percentileSorted(sorted, spec.hiPct), lo + spec.minRange);
  return { lo, hi };
}

export function applyRange(x: number, r: Range): number {
  const v = (x - r.lo) / (r.hi - r.lo);
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Per-frame one-pole coefficient for time constant `tauSec` at `rate` Hz. */
export function onePoleCoef(tauSec: number, rate: number): number {
  return tauSec <= 0 ? 0 : Math.exp(-1 / (tauSec * rate));
}

/** Zero-phase smoothing: one-pole forward then backward over a strided channel, in place. */
export function filtfilt(data: Float32Array | Float64Array, stride: number, ch: number, frames: number, a: number): void {
  if (frames === 0) return;
  let y = data[ch]!;
  for (let f = 0; f < frames; f++) {
    const i = f * stride + ch;
    y = a * y + (1 - a) * data[i]!;
    data[i] = y;
  }
  y = data[(frames - 1) * stride + ch]!;
  for (let f = frames - 1; f >= 0; f--) {
    const i = f * stride + ch;
    y = a * y + (1 - a) * data[i]!;
    data[i] = y;
  }
}

/** Instant attack, exponential release, in place. */
export function peakDecay(data: Float32Array | Float64Array, stride: number, ch: number, frames: number, release: number): void {
  let y = 0;
  for (let f = 0; f < frames; f++) {
    const i = f * stride + ch;
    y = Math.max(data[i]!, y * release);
    data[i] = y;
  }
}

/**
 * Whole-track normalization + look-ahead smoothing. `raw` is frame-major,
 * RAW_FEATURE_COUNT values per frame. Returns 0..1 values in the same layout
 * and the ranges used.
 */
export function normalizeTrack(raw: Float64Array, frames: number, fps: number): { values: Float32Array; ranges: Range[] } {
  const C = RAW_FEATURE_COUNT;
  const smoothed = Float64Array.from(raw);
  const a = onePoleCoef(SMOOTH_TAU_SEC, fps);
  for (let ch = 0; ch < C; ch++) if (ch !== RAW_ONSET) filtfilt(smoothed, C, ch, frames, a);
  const ranges: Range[] = [];
  const col = new Float64Array(frames);
  for (let ch = 0; ch < C; ch++) {
    for (let f = 0; f < frames; f++) col[f] = smoothed[f * C + ch]!;
    col.sort();
    ranges.push(rangeFor(col, NORM_SPECS[ch]!));
  }
  const values = new Float32Array(frames * C);
  for (let f = 0; f < frames; f++) {
    for (let ch = 0; ch < C; ch++) values[f * C + ch] = applyRange(smoothed[f * C + ch]!, ranges[ch]!);
  }
  peakDecay(values, C, RAW_ONSET, frames, onePoleCoef(ONSET_RELEASE_SEC, fps));
  return { values, ranges };
}

/**
 * Causal normalizer for the live path: rolling-window percentiles (auto-gain)
 * plus attack/release smoothing. Push one raw vector per analysis hop.
 */
export class RollingAutoGain {
  private readonly capacity: number;
  private readonly history: Float64Array;
  private readonly sortBuf: Float64Array;
  private count = 0;
  private head = 0;
  private sinceUpdate = Infinity;
  private readonly updateEvery: number;
  private ranges: Range[];
  private readonly state = new Float64Array(RAW_FEATURE_COUNT);
  private readonly attack: number;
  private readonly release: number;
  private readonly onsetRelease: number;

  constructor(rate: number, windowSec = AUTO_GAIN_WINDOW_SEC) {
    this.capacity = Math.max(1, Math.round(windowSec * rate));
    this.history = new Float64Array(this.capacity * RAW_FEATURE_COUNT);
    this.sortBuf = new Float64Array(this.capacity);
    this.updateEvery = Math.max(1, Math.round(AUTO_GAIN_UPDATE_SEC * rate));
    this.ranges = NORM_SPECS.map((s) => ({ lo: s.loFixed ?? 0, hi: (s.loFixed ?? 0) + s.minRange }));
    this.attack = onePoleCoef(LIVE_ATTACK_SEC, rate);
    this.release = onePoleCoef(LIVE_RELEASE_SEC, rate);
    this.onsetRelease = onePoleCoef(ONSET_RELEASE_SEC, rate);
  }

  get currentRanges(): readonly Range[] {
    return this.ranges;
  }

  /** Push one raw vector; writes normalized, smoothed 0..1 values to `out`. */
  push(raw: ArrayLike<number>, out: Float32Array | Float64Array): void {
    const C = RAW_FEATURE_COUNT;
    for (let ch = 0; ch < C; ch++) this.history[this.head * C + ch] = raw[ch]!;
    this.head = (this.head + 1) % this.capacity;
    this.count = Math.min(this.count + 1, this.capacity);
    if (++this.sinceUpdate >= this.updateEvery) {
      this.sinceUpdate = 0;
      this.recompute();
    }
    for (let ch = 0; ch < C; ch++) {
      const v = applyRange(raw[ch]!, this.ranges[ch]!);
      const y = this.state[ch]!;
      if (ch === RAW_ONSET) this.state[ch] = Math.max(v, y * this.onsetRelease);
      else {
        const a = v > y ? this.attack : this.release;
        this.state[ch] = a * y + (1 - a) * v;
      }
      out[ch] = this.state[ch]!;
    }
  }

  private recompute(): void {
    const C = RAW_FEATURE_COUNT;
    const n = this.count;
    const buf = this.sortBuf.subarray(0, n);
    this.ranges = NORM_SPECS.map((spec, ch) => {
      for (let i = 0; i < n; i++) buf[i] = this.history[i * C + ch]!;
      buf.sort();
      return rangeFor(buf, spec);
    });
  }
}
