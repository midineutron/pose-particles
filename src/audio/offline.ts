/**
 * Offline whole-song pre-pass: decode -> mono -> one FrameAnalyzer step per
 * output frame -> whole-track normalization + look-ahead smoothing ->
 * OfflineFeatureSource (pure lookup by FrameClock). Deterministic: no clocks,
 * no AnalyserNode; the same samples always give the same Float32 values.
 */
import { frameCountForSamples, frameToSample, sampleToFrame } from '../core/clock';
import type { FrameClock } from '../core/clock';
import { ZERO_FEATURES } from '../core/features';
import type { FeatureFrame, FeatureSource } from '../core/features';
import { FrameAnalyzer, RAW_FEATURE_COUNT, RAW_HIGH, RAW_LOUDNESS, RAW_LOW, RAW_MID, RAW_ONSET } from './dsp';
import { normalizeTrack } from './normalize';
import type { Range } from './normalize';

export const OFFLINE_FEATURES_VERSION = 1;

/** Serializable pre-pass result. `values` is frame-major: low, mid, high, onset, loudness. */
export interface OfflineFeatureData {
  readonly version: number;
  readonly fps: number;
  readonly sampleRate: number;
  readonly sampleCount: number;
  readonly frameCount: number;
  readonly values: Float32Array;
  /** Normalization ranges actually used (raw units), for diagnostics. */
  readonly ranges: readonly Range[];
}

/** Average channels to mono. */
export function downmix(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) return channels[0]!;
  const n = channels[0]!.length;
  const out = new Float32Array(n);
  const g = 1 / channels.length;
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] = out[i]! + ch[i]! * g;
  return out;
}

/**
 * Raw (unnormalized) features for every output frame. Frame f's window is the
 * fftSize samples ending at frameToSample(f + 1) (zero before sample 0 and
 * after the end).
 */
export function computeRawFeatures(mono: Float32Array, sampleRate: number, fps: number): { raw: Float64Array; frames: number } {
  const frames = frameCountForSamples(mono.length, fps, sampleRate);
  const analyzer = new FrameAnalyzer(sampleRate);
  const n = analyzer.fftSize;
  const raw = new Float64Array(frames * RAW_FEATURE_COUNT);
  const tmp = new Float32Array(n);
  for (let f = 0; f < frames; f++) {
    const end = frameToSample(f + 1, fps, sampleRate);
    const start = end - n;
    if (start >= 0 && end <= mono.length) {
      analyzer.analyze(mono.subarray(start, end), 0, raw, f * RAW_FEATURE_COUNT);
    } else {
      tmp.fill(0);
      for (let i = Math.max(0, start); i < Math.min(end, mono.length); i++) tmp[i - start] = mono[i]!;
      analyzer.analyze(tmp, 0, raw, f * RAW_FEATURE_COUNT);
    }
  }
  return { raw, frames };
}

/** The full pre-pass on decoded mono samples. */
export function analyzeOffline(mono: Float32Array, sampleRate: number, fps: number): OfflineFeatureData {
  const { raw, frames } = computeRawFeatures(mono, sampleRate, fps);
  const { values, ranges } = normalizeTrack(raw, frames, fps);
  return { version: OFFLINE_FEATURES_VERSION, fps, sampleRate, sampleCount: mono.length, frameCount: frames, values, ranges };
}

/**
 * Decode an encoded file with the browser decoder, resampled to `sampleRate`
 * (the offline render's audio rate). Browser only.
 */
export async function decodeAudioFile(data: ArrayBuffer, sampleRate = 48000): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  return ctx.decodeAudioData(data.slice(0));
}

/** Pre-pass straight from an AudioBuffer (all channels downmixed). */
export function analyzeAudioBuffer(buffer: AudioBuffer, fps: number): OfflineFeatureData {
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  return analyzeOffline(downmix(channels), buffer.sampleRate, fps);
}

function frameAt(values: Float32Array, f: number): FeatureFrame {
  const o = f * RAW_FEATURE_COUNT;
  return {
    low: values[o + RAW_LOW]!,
    mid: values[o + RAW_MID]!,
    high: values[o + RAW_HIGH]!,
    onset: values[o + RAW_ONSET]!,
    loudness: values[o + RAW_LOUDNESS]!,
  };
}

/**
 * Pure lookup into a pre-pass. Same clock -> same value, always. A clock at a
 * different fps than the pre-pass is mapped through the sample domain (the
 * pre-pass frame containing the clock's first sample). Past the end -> zeros.
 */
export class OfflineFeatureSource implements FeatureSource {
  constructor(readonly data: OfflineFeatureData) {}

  at(clock: FrameClock): FeatureFrame {
    if (clock.fps === this.data.fps) return this.frame(clock.frameIndex);
    return this.atSample(frameToSample(clock.frameIndex, clock.fps, this.data.sampleRate));
  }

  /** Preview: look up by audio playback position in samples. */
  atSample(sampleIndex: number): FeatureFrame {
    return this.frame(sampleToFrame(Math.max(0, Math.floor(sampleIndex)), this.data.fps, this.data.sampleRate));
  }

  private frame(f: number): FeatureFrame {
    return f < this.data.frameCount ? frameAt(this.data.values, f) : ZERO_FEATURES;
  }
}

const MAGIC = 0x50504146; // 'PPAF'

/** Binary form for caching (IndexedDB / Cache API): [magic u32][header len u32][JSON header][pad][f32 values]. */
export function serializeOfflineFeatures(d: OfflineFeatureData): ArrayBuffer {
  const header = new TextEncoder().encode(
    JSON.stringify({ version: d.version, fps: d.fps, sampleRate: d.sampleRate, sampleCount: d.sampleCount, frameCount: d.frameCount, ranges: d.ranges }),
  );
  const dataOffset = Math.ceil((8 + header.length) / 4) * 4;
  const buf = new ArrayBuffer(dataOffset + d.values.byteLength);
  const view = new DataView(buf);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, header.length, true);
  new Uint8Array(buf, 8, header.length).set(header);
  new Float32Array(buf, dataOffset, d.values.length).set(d.values);
  return buf;
}

export function deserializeOfflineFeatures(buf: ArrayBuffer): OfflineFeatureData {
  const view = new DataView(buf);
  if (buf.byteLength < 8 || view.getUint32(0, true) !== MAGIC) throw new Error('not an offline feature blob');
  const len = view.getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, len))) as Omit<OfflineFeatureData, 'values'>;
  if (h.version !== OFFLINE_FEATURES_VERSION) throw new Error(`unsupported offline feature version ${h.version}`);
  const dataOffset = Math.ceil((8 + len) / 4) * 4;
  const values = new Float32Array(buf.slice(dataOffset, dataOffset + h.frameCount * RAW_FEATURE_COUNT * 4));
  return { ...h, values };
}
