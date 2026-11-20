/**
 * Shared audio DSP, used unchanged by the offline pre-pass and the live
 * analyzer (AudioWorklet). Pure TypeScript, deterministic, no Web Audio nodes.
 *
 * One analysis per output video frame. Frame f covers samples
 * [frameToSample(f), frameToSample(f + 1)) (core/clock.ts integer math, so
 * frame N maps to the same samples forever, no drift). Its analysis window is
 * the `fftSize` samples ENDING at the end of that interval, i.e. causal: the
 * live analyzer can compute exactly the same thing the moment the frame's last
 * sample arrives.
 *
 * Window: asymmetric. Rising half-Hann over the first fftSize - TAIL samples,
 * falling half-Hann over the last TAIL (128) samples. A plain Hann would weight
 * a transient that lands late in frame f lower than in frame f + 1, moving the
 * onset peak one frame late; with this window everything inside frame f's
 * interval (except its last ~TAIL/2 samples, ~1.5 ms) has near-full weight in
 * frame f and less weight in frame f + 1, so the flux peak lands in the frame
 * that contains the transient (criterion 3).
 *
 * Raw features per frame (unnormalized; see normalize.ts):
 *   0 low       band energy dB, 20 Hz .. 250 Hz
 *   1 mid       band energy dB, 250 Hz .. 4 kHz
 *   2 high      band energy dB, 4 kHz .. 16 kHz (capped at Nyquist)
 *   3 onset     spectral flux: sum of positive log-magnitude increases vs the previous frame
 *   4 loudness  RMS of the (unwindowed) analysis window, dB
 */
import { FFT } from './fft';

export const BAND_EDGES_HZ = { lowMin: 20, lowMid: 250, midHigh: 4000, highMax: 16000 } as const;
export const RAW_FEATURE_COUNT = 5;
export const RAW_LOW = 0;
export const RAW_MID = 1;
export const RAW_HIGH = 2;
export const RAW_ONSET = 3;
export const RAW_LOUDNESS = 4;
/** dB floor so digital silence is finite. */
export const DB_FLOOR = -120;
/** Log compression for flux: log(1 + FLUX_GAMMA * |X|), |X| normalized to amplitude. */
export const FLUX_GAMMA = 1000;
const TAIL = 128;

/** 2048 at <= 48 kHz (~43 ms), 4096 above. */
export function fftSizeFor(sampleRate: number): number {
  return sampleRate > 48000 ? 4096 : 2048;
}

export function analysisWindow(size: number): Float64Array {
  const w = new Float64Array(size);
  const rise = size - TAIL;
  for (let i = 0; i < rise; i++) w[i] = Math.sin((Math.PI / 2) * (i / rise)) ** 2;
  for (let i = 0; i < TAIL; i++) w[rise + i] = Math.cos((Math.PI / 2) * ((i + 1) / TAIL)) ** 2;
  return w;
}

function toDb(power: number): number {
  return power > 1e-12 ? Math.max(DB_FLOOR, 10 * Math.log10(power)) : DB_FLOOR;
}

/**
 * Stateful per-frame analyzer (state = previous frame's log spectrum, for flux).
 * Feed windows in frame order; both the offline and live paths use this class.
 */
export class FrameAnalyzer {
  readonly sampleRate: number;
  readonly fftSize: number;
  private readonly fft: FFT;
  private readonly window: Float64Array;
  private readonly winNorm: number;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private prevLog: Float64Array;
  private curLog: Float64Array;
  private readonly bins: { lo0: number; lo1: number; mi1: number; hi1: number };

  constructor(sampleRate: number, fftSize = fftSizeFor(sampleRate)) {
    this.sampleRate = sampleRate;
    this.fftSize = fftSize;
    this.fft = new FFT(fftSize);
    this.window = analysisWindow(fftSize);
    let s = 0;
    for (let i = 0; i < fftSize; i++) s += this.window[i]!;
    this.winNorm = s;
    this.re = new Float64Array(fftSize);
    this.im = new Float64Array(fftSize);
    this.prevLog = new Float64Array(fftSize / 2 + 1);
    this.curLog = new Float64Array(fftSize / 2 + 1);
    const binHz = sampleRate / fftSize;
    const nyq = fftSize / 2;
    const bin = (hz: number) => Math.min(nyq + 1, Math.max(1, Math.round(hz / binHz)));
    this.bins = {
      lo0: bin(BAND_EDGES_HZ.lowMin),
      lo1: bin(BAND_EDGES_HZ.lowMid),
      mi1: bin(BAND_EDGES_HZ.midHigh),
      hi1: bin(Math.min(BAND_EDGES_HZ.highMax, sampleRate / 2)),
    };
  }

  /** Forget the previous spectrum (flux restarts as if preceded by silence). */
  reset(): void {
    this.prevLog.fill(0);
  }

  /**
   * Analyze one frame. `buf` holds the window samples: `buf[(start + i) % buf.length]`
   * for i in 0..fftSize-1 (a plain array with start 0, or a ring buffer).
   * Writes RAW_FEATURE_COUNT values to `out[offset..]`.
   */
  analyze(buf: Float32Array | Float64Array, start: number, out: Float32Array | Float64Array, offset = 0): void {
    const n = this.fftSize;
    const len = buf.length;
    const re = this.re;
    const im = this.im;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const x = buf[(start + i) % len]!;
      sq += x * x;
      re[i] = x * this.window[i]!;
      im[i] = 0;
    }
    this.fft.transform(re, im);
    // Amplitude-normalized power: a full-scale sine reads ~0.25 (about -6 dB) in its bin.
    const norm = 1 / (this.winNorm * this.winNorm);
    const { lo0, lo1, mi1, hi1 } = this.bins;
    let low = 0;
    let mid = 0;
    let high = 0;
    let flux = 0;
    const half = n / 2;
    for (let k = 1; k <= half; k++) {
      const p = (re[k]! * re[k]! + im[k]! * im[k]!) * norm;
      if (k >= lo0 && k < lo1) low += p;
      else if (k >= lo1 && k < mi1) mid += p;
      else if (k >= mi1 && k < hi1) high += p;
      const l = Math.log1p(FLUX_GAMMA * Math.sqrt(p));
      this.curLog[k] = l;
      const d = l - this.prevLog[k]!;
      if (d > 0) flux += d;
    }
    const t = this.prevLog;
    this.prevLog = this.curLog;
    this.curLog = t;
    out[offset + RAW_LOW] = toDb(low);
    out[offset + RAW_MID] = toDb(mid);
    out[offset + RAW_HIGH] = toDb(high);
    out[offset + RAW_ONSET] = flux / half;
    out[offset + RAW_LOUDNESS] = toDb(sq / n);
  }
}
