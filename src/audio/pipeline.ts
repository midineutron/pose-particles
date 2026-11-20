/**
 * Causal live pipeline: the same FrameAnalyzer as the offline pre-pass, fed
 * sample blocks of any size, emitting one analysis per hop. Hop k ends at
 * sample frameToSample(k + 1, hopRate, sampleRate), exactly like offline
 * frame k at fps = hopRate, so live raw features equal offline raw features
 * for the same signal. Normalization is the rolling auto-gain (normalize.ts).
 * Pure: runs in the AudioWorklet, the ScriptProcessor fallback, and tests.
 */
import { frameToSample } from '../core/clock';
import { FrameAnalyzer, RAW_FEATURE_COUNT } from './dsp';
import { RollingAutoGain } from './normalize';

export const LIVE_HOP_RATE = 60;

export class LiveFeaturePipeline {
  readonly sampleRate: number;
  readonly hopRate: number;
  private readonly analyzer: FrameAnalyzer;
  private readonly gain: RollingAutoGain;
  private readonly ring: Float32Array;
  private writePos = 0;
  private samples = 0;
  private hop = 0;
  private nextEnd: number;
  /** Raw features of the latest hop. */
  readonly raw = new Float64Array(RAW_FEATURE_COUNT);
  /** Normalized 0..1 features of the latest hop (low, mid, high, onset, loudness). */
  readonly values = new Float32Array(RAW_FEATURE_COUNT);

  constructor(sampleRate: number, hopRate = LIVE_HOP_RATE, autoGainWindowSec?: number) {
    this.sampleRate = sampleRate;
    this.hopRate = hopRate;
    this.analyzer = new FrameAnalyzer(sampleRate);
    this.gain = new RollingAutoGain(hopRate, autoGainWindowSec);
    this.ring = new Float32Array(this.analyzer.fftSize);
    this.nextEnd = frameToSample(1, hopRate, sampleRate);
  }

  /** Hops completed so far. */
  get hopCount(): number {
    return this.hop;
  }

  /**
   * Push mono samples. `onHop(hopIndex)` fires after each completed hop, with
   * `raw` and `values` updated.
   */
  process(block: Float32Array, onHop?: (hopIndex: number) => void): void {
    const n = this.ring.length;
    for (let i = 0; i < block.length; i++) {
      this.ring[this.writePos] = block[i]!;
      this.writePos = this.writePos + 1 === n ? 0 : this.writePos + 1;
      this.samples++;
      if (this.samples === this.nextEnd) {
        this.analyzer.analyze(this.ring, this.writePos, this.raw);
        this.gain.push(this.raw, this.values);
        const k = this.hop++;
        this.nextEnd = frameToSample(this.hop + 1, this.hopRate, this.sampleRate);
        onHop?.(k);
      }
    }
  }
}
