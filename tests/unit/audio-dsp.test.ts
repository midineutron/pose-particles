import { describe, expect, it } from 'vitest';
import { frameCountForSamples, frameToSample, makeFrameClock, sampleToFrame } from '../../src/core/clock';
import { Rng } from '../../src/core/rng';
import { FFT } from '../../src/audio/fft';
import { RAW_FEATURE_COUNT, RAW_ONSET } from '../../src/audio/dsp';
import {
  OfflineFeatureSource,
  analyzeOffline,
  computeRawFeatures,
  deserializeOfflineFeatures,
  serializeOfflineFeatures,
} from '../../src/audio/offline';
import { LiveFeaturePipeline } from '../../src/audio/pipeline';

function noise(n: number, seed = 7, amp = 0.3): Float32Array {
  const rng = new Rng(seed);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = (rng.next() * 2 - 1) * amp;
  return x;
}

/** Silence with a 1 ms full-scale click starting at `at` (same shape as scripts/fixtures/sync-fixture.mjs). */
function click(sr: number, durSec: number, at: number): Float32Array {
  const x = new Float32Array(Math.round(sr * durSec));
  const len = Math.round(sr / 1000);
  for (let i = 0; i < len && at + i < x.length; i++) x[at + i] = 32767 / 32768;
  return x;
}

function argmaxOnset(raw: ArrayLike<number>, frames: number): number {
  let best = 0;
  for (let f = 1; f < frames; f++) if (raw[f * RAW_FEATURE_COUNT + RAW_ONSET]! > raw[best * RAW_FEATURE_COUNT + RAW_ONSET]!) best = f;
  return best;
}

describe('FFT', () => {
  it('matches a naive DFT', () => {
    const n = 64;
    const x = noise(n, 3);
    const re = Float64Array.from(x);
    const im = new Float64Array(n);
    new FFT(n).transform(re, im);
    for (let k = 0; k < n; k++) {
      let r = 0;
      let i = 0;
      for (let t = 0; t < n; t++) {
        r += x[t]! * Math.cos((-2 * Math.PI * k * t) / n);
        i += x[t]! * Math.sin((-2 * Math.PI * k * t) / n);
      }
      expect(re[k]).toBeCloseTo(r, 9);
      expect(im[k]).toBeCloseTo(i, 9);
    }
  });
});

describe('frame <-> sample alignment over 6 minutes', () => {
  it.each([
    [44100, 60],
    [48000, 30],
  ])('sr %i fps %i: hops tile the track exactly, no drift', (sr, fps) => {
    const samples = 6 * 60 * sr + 12345;
    const frames = frameCountForSamples(samples, fps, sr);
    expect(frames).toBe(Math.ceil((samples * fps) / sr));
    let covered = 0;
    for (let f = 0; f < frames; f++) {
      const a = frameToSample(f, fps, sr);
      const b = frameToSample(f + 1, fps, sr);
      expect(a).toBe(covered);
      covered = b;
      // Every sample of the hop belongs to frame f.
      expect(sampleToFrame(a, fps, sr)).toBe(f);
      expect(sampleToFrame(b - 1, fps, sr)).toBe(f);
    }
    expect(covered).toBeGreaterThanOrEqual(samples);
    expect(frameToSample(frames - 1, fps, sr)).toBeLessThan(samples);
    // Exactly whole seconds land exactly on frame starts: no accumulated error.
    expect(frameToSample(360 * fps, fps, sr)).toBe(360 * sr);
  });

  it('pre-pass produces exactly frameCountForSamples frames and is deterministic', () => {
    const sr = 48000;
    const fps = 30;
    const x = noise(sr * 3 + 7);
    const a = analyzeOffline(x, sr, fps);
    const b = analyzeOffline(x, sr, fps);
    expect(a.frameCount).toBe(frameCountForSamples(x.length, fps, sr));
    expect(a.values.length).toBe(a.frameCount * RAW_FEATURE_COUNT);
    expect(Buffer.from(a.values.buffer).equals(Buffer.from(b.values.buffer))).toBe(true);
  });
});

describe('onset timing (criterion 3, audio side)', () => {
  const cases: [number, number, number][] = [
    [48000, 30, 5 * 48000],
    [44100, 60, 5 * 44100],
    [48000, 60, 5 * 48000],
    [44100, 30, 5 * 44100],
    // Off-grid clicks: early, middle and late within a frame.
    [48000, 60, 5 * 48000 + 37],
    [48000, 60, 5 * 48000 + 400],
    [44100, 60, 5 * 44100 + 600],
    [48000, 30, 5 * 48000 + 1400],
  ];
  it.each(cases)('sr %i fps %i click at sample %i -> peak in the frame containing it', (sr, fps, at) => {
    const x = click(sr, 10, at);
    const { raw, frames } = computeRawFeatures(x, sr, fps);
    const expected = sampleToFrame(at, fps, sr);
    expect(argmaxOnset(raw, frames)).toBe(expected);
    const d = analyzeOffline(x, sr, fps);
    const src = new OfflineFeatureSource(d);
    expect(src.at(makeFrameClock(expected, fps)).onset).toBe(1);
    expect(src.at(makeFrameClock(expected - 1, fps)).onset).toBe(0);
  });

  it('click at 5.000 s lands in frame 150 at 30 fps and 300 at 60 fps', () => {
    for (const [fps, frame] of [[30, 150], [60, 300]] as const) {
      const x = click(48000, 10, 240000);
      const d = analyzeOffline(x, 48000, fps);
      expect(argmaxOnset(d.values, d.frameCount)).toBe(frame);
    }
  });
});

describe('normalization', () => {
  it('maps whole-track percentiles to 0..1 and clamps', () => {
    const sr = 48000;
    const fps = 60;
    // 4 s quiet noise then 4 s loud noise.
    const x = new Float32Array(sr * 8);
    const q = noise(sr * 4, 1, 0.01);
    const l = noise(sr * 4, 2, 0.5);
    x.set(q, 0);
    x.set(l, sr * 4);
    const d = analyzeOffline(x, sr, fps);
    const src = new OfflineFeatureSource(d);
    for (let i = 0; i < d.values.length; i++) {
      expect(d.values[i]).toBeGreaterThanOrEqual(0);
      expect(d.values[i]).toBeLessThanOrEqual(1);
    }
    const quiet = src.at(makeFrameClock(2 * fps, fps));
    const loud = src.at(makeFrameClock(6 * fps, fps));
    for (const k of ['low', 'mid', 'high', 'loudness'] as const) {
      expect(quiet[k]).toBeLessThan(0.05);
      expect(loud[k]).toBeGreaterThan(0.95);
    }
    // Look-ahead: the zero-phase smoother starts rising before the transition frame.
    const before = src.at(makeFrameClock(4 * fps - 2, fps)).loudness;
    expect(before).toBeGreaterThan(quiet.loudness);
  });

  it('silence normalizes to zeros (minimum range guard)', () => {
    const d = analyzeOffline(new Float32Array(48000 * 2), 48000, 30);
    expect(d.values.every((v) => v === 0)).toBe(true);
  });

  it('serializes and deserializes losslessly; lookup at another fps goes through samples', () => {
    const d = analyzeOffline(noise(44100 * 2), 44100, 60);
    const r = deserializeOfflineFeatures(serializeOfflineFeatures(d));
    expect(r.frameCount).toBe(d.frameCount);
    expect(r.ranges).toEqual(d.ranges);
    expect(Array.from(r.values)).toEqual(Array.from(d.values));
    const src = new OfflineFeatureSource(r);
    expect(src.at(makeFrameClock(30, 30))).toEqual(src.at(makeFrameClock(60, 60)));
    expect(src.at(makeFrameClock(10_000, 60)).loudness).toBe(0);
  });
});

describe('live pipeline uses the same DSP', () => {
  it('live raw features equal offline raw features hop for hop, for any block size', () => {
    const sr = 44100;
    const fps = 60;
    const x = noise(sr * 2, 11);
    const off = computeRawFeatures(x, sr, fps);
    for (const block of [128, 1000]) {
      const live = new LiveFeaturePipeline(sr, fps);
      const got: number[] = [];
      for (let i = 0; i < x.length; i += block) {
        live.process(x.subarray(i, i + block), () => got.push(...live.raw));
        for (const v of live.values) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
      }
      // Live only emits complete hops; offline also emits a final partial one.
      const full = Math.floor((x.length * fps) / sr);
      expect(got.length).toBe(full * RAW_FEATURE_COUNT);
      expect(got).toEqual(Array.from(off.raw.subarray(0, full * RAW_FEATURE_COUNT)));
    }
  });
});

describe('pre-pass speed', () => {
  it('analyzes a 6-minute 48 kHz song at 60 fps in a few seconds', () => {
    const sr = 48000;
    const x = noise(sr * 360, 5);
    const t0 = performance.now();
    const d = analyzeOffline(x, sr, 60);
    const ms = performance.now() - t0;
    console.log(`pre-pass 6 min @48k/60fps: ${ms.toFixed(0)} ms, ${d.frameCount} frames`);
    expect(d.frameCount).toBe(21600);
    expect(ms).toBeLessThan(5000);
  });
});
