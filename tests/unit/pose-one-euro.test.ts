import { describe, expect, it } from 'vitest';
import { LANDMARK_STRIDE, PERSON_STRIDE, ParamRegistry, emptyPose, type PoseFrame } from '../../src/core';
import {
  DEFAULT_POSE_SMOOTHING,
  OneEuroFilter,
  POSE_SMOOTHING_PARAMS,
  PoseSmoother,
  smoothingFactor,
  smoothingFromParams,
} from '../../src/pose';

describe('OneEuroFilter', () => {
  it('returns the first sample unchanged', () => {
    expect(new OneEuroFilter(1, 0, 1).filter(3.5, 1 / 60)).toBe(3.5);
  });

  it('with beta 0 is an exponential smoother with alpha from minCutoff', () => {
    const f = new OneEuroFilter(1, 0, 1);
    const dt = 1 / 60;
    const a = smoothingFactor(1, dt);
    f.filter(0, dt);
    expect(f.filter(1, dt)).toBeCloseTo(a, 12);
    expect(f.filter(1, dt)).toBeCloseTo(a + a * (1 - a), 12);
  });

  it('smoothingFactor matches 1 / (1 + tau / dt)', () => {
    const cutoff = 2;
    const dt = 1 / 30;
    const tau = 1 / (2 * Math.PI * cutoff);
    expect(smoothingFactor(cutoff, dt)).toBeCloseTo(1 / (1 + tau / dt), 12);
  });

  it('is constant on constant input and converges on a step', () => {
    const f = new OneEuroFilter(1, 0.5, 1);
    for (let i = 0; i < 10; i++) expect(f.filter(2, 1 / 60)).toBe(2);
    let y = 0;
    for (let i = 0; i < 600; i++) y = f.filter(3, 1 / 60);
    expect(y).toBeCloseTo(3, 6);
  });

  it('higher beta lags less on fast motion', () => {
    const run = (beta: number) => {
      const f = new OneEuroFilter(1, beta, 1);
      let y = 0;
      for (let i = 0; i <= 30; i++) y = f.filter(i / 30, 1 / 60); // ramp at 2 units/s
      return 1 - y; // lag behind the true value 1
    };
    expect(run(10)).toBeLessThan(run(0) / 2);
  });

  it('reduces jitter variance at rest', () => {
    const f = new OneEuroFilter(1, 0, 1);
    const noise = (i: number) => ((i * 7919) % 13) / 13 - 0.5; // deterministic pseudo-noise
    let varIn = 0;
    let varOut = 0;
    for (let i = 0; i < 300; i++) {
      const y = f.filter(noise(i), 1 / 60);
      if (i > 60) {
        varIn += noise(i) ** 2;
        varOut += y ** 2;
      }
    }
    expect(varOut).toBeLessThan(varIn * 0.2);
  });
});

function frame(ts: number, x: number, vis = 1): PoseFrame {
  const lm = new Float32Array(PERSON_STRIDE);
  for (let i = 0; i < lm.length; i += LANDMARK_STRIDE) {
    lm[i] = x;
    lm[i + 1] = 0.5;
    lm[i + 2] = 0;
    lm[i + 3] = vis;
  }
  return { present: true, personCount: 1, landmarks: lm, mask: null, sourceTimestampUs: ts, sourceWidth: 1280, sourceHeight: 720 };
}

const us = (f: number, fps = 60) => Math.round((f * 1e6) / fps);

describe('PoseSmoother', () => {
  it('ParamDefs register cleanly and map to params', () => {
    const reg = new ParamRegistry();
    reg.register(...POSE_SMOOTHING_PARAMS);
    expect(smoothingFromParams(reg.defaults())).toEqual(DEFAULT_POSE_SMOOTHING);
  });

  it('is deterministic for the same frame sequence', () => {
    const seq = Array.from({ length: 120 }, (_, i) => frame(us(i), Math.sin(i / 7) * 0.3 + 0.5));
    const a = new PoseSmoother(DEFAULT_POSE_SMOOTHING, 60);
    const b = new PoseSmoother(DEFAULT_POSE_SMOOTHING, 60);
    const outA = seq.map((f) => Array.from(a.apply(f).landmarks));
    const outB = seq.map((f) => Array.from(b.apply(f).landmarks));
    expect(outB).toEqual(outA);
  });

  it('uses source-timestamp dt: a 30 fps clip moves further per frame than a 60 fps one', () => {
    const p = { ...DEFAULT_POSE_SMOOTHING, beta: 0 };
    const s30 = new PoseSmoother(p, 30);
    const s60 = new PoseSmoother(p, 60);
    s30.apply(frame(0, 0));
    s60.apply(frame(0, 0));
    const y30 = s30.apply(frame(us(1, 30), 1)).landmarks[0]!;
    const y60 = s60.apply(frame(us(1, 60), 1)).landmarks[0]!;
    expect(y30).toBeCloseTo(smoothingFactor(p.minCutoff, 1 / 30), 5);
    expect(y60).toBeCloseTo(smoothingFactor(p.minCutoff, 1 / 60), 5);
  });

  it('a repeated source frame (VFR hold) does not advance the filter', () => {
    const s = new PoseSmoother(DEFAULT_POSE_SMOOTHING, 60);
    s.apply(frame(0, 0));
    const a = s.apply(frame(us(1), 1));
    const b = s.apply(frame(us(1), 1));
    expect(b).toBe(a);
  });

  it('holds low-visibility landmarks and restarts them when visible again', () => {
    const s = new PoseSmoother(DEFAULT_POSE_SMOOTHING, 60);
    s.apply(frame(0, 0.2));
    const held = s.apply(frame(us(1), 0.9, 0.1)).landmarks;
    expect(held[0]).toBeCloseTo(0.2, 6); // hidden: hold last smoothed x
    expect(held[3]).toBeCloseTo(0.1, 6); // visibility passes through raw
    const back = s.apply(frame(us(2), 0.9, 1)).landmarks;
    expect(back[0]).toBeCloseTo(0.9, 6); // restarted filter: no lag from the stale value
  });

  it('absent person passes through and resets', () => {
    const s = new PoseSmoother(DEFAULT_POSE_SMOOTHING, 60);
    s.apply(frame(0, 0));
    s.apply(frame(us(1), 0.1));
    const gone = emptyPose(us(2));
    expect(s.apply(gone)).toBe(gone);
    expect(s.apply(frame(us(3), 0.8)).landmarks[0]).toBeCloseTo(0.8, 6);
  });

  it('enabled = 0 is a raw passthrough', () => {
    const s = new PoseSmoother({ ...DEFAULT_POSE_SMOOTHING, enabled: 0 }, 60);
    s.apply(frame(0, 0));
    expect(s.apply(frame(us(1), 1)).landmarks[0]).toBe(1);
  });
});
