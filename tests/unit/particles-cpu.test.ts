import { describe, expect, it } from 'vitest';
import { ParamRegistry, REFERENCE_PARTICLE_COUNT, emptyPose } from '../../src/core';
import { MIN_SPRITE_PX, densityScales } from '../../src/particles/density';
import { buildCandidates } from '../../src/particles/homes';
import { PARTICLE_PARAMS, readParam, registerParticleParams } from '../../src/particles/params';
import { BONE_COUNT, SkeletonTracker, imageToWorldScale } from '../../src/particles/skeleton';
import { SyntheticPose } from '../../src/particles/synthetic';

describe('particle params', () => {
  it('register cleanly with unique, namespaced ids', () => {
    const reg = new ParamRegistry();
    registerParticleParams(reg);
    expect(reg.list()).toHaveLength(PARTICLE_PARAMS.length);
    for (const d of PARTICLE_PARAMS) expect(d.id.startsWith('particles.')).toBe(true);
  });
  it('readParam falls back to defaults and rejects unknown ids', () => {
    expect(readParam({}, 'particles.spring')).toBe(60);
    expect(readParam({ 'particles.spring': 3 }, 'particles.spring')).toBe(3);
    expect(() => readParam({}, 'particles.nope')).toThrow();
  });
});

describe('densityScales', () => {
  const energy = (count: number, h: number) => {
    const s = densityScales(count, h, 3);
    return count * s.sizePx * s.sizePx * s.alphaScale / (h * h);
  };
  it('is the identity at reference count and 1080p', () => {
    const s = densityScales(REFERENCE_PARTICLE_COUNT, 1080, 3);
    expect(s.sizePx).toBe(3);
    expect(s.alphaScale).toBe(1);
  });
  it('keeps energy per frame area constant across counts and resolutions', () => {
    const ref = energy(REFERENCE_PARTICLE_COUNT, 1080);
    for (const n of [200_000, 1_000_000, 4_000_000]) for (const h of [720, 1080, 1920, 2160]) {
      expect(energy(n, h) / ref).toBeCloseTo(1, 6);
    }
  });
  it('keeps energy per placed-image area constant when the image is letterboxed (16:9 in 9:16)', () => {
    const k = (1080 / 1920) ** 2; // contained 16:9 image height / 1920 output height
    const perImageArea = (n: number) => {
      const s = densityScales(n, 1920, 3, k);
      return (n * s.sizePx * s.sizePx * s.alphaScale) / (1920 * k * 1080); // image: 1080 wide, 1920k tall
    };
    const ref = energy(REFERENCE_PARTICLE_COUNT, 1080) * (1080 / 1920); // landscape, image = frame
    for (const n of [REFERENCE_PARTICLE_COUNT, 1_000_000]) expect(perImageArea(n) / ref).toBeCloseTo(1, 6);
    // Sprite world size shrinks with the image: 2 * sizePx / heightPx.
    expect(densityScales(REFERENCE_PARTICLE_COUNT, 1920, 3, k).sizeWorld / densityScales(REFERENCE_PARTICLE_COUNT, 1080, 3).sizeWorld).toBeCloseTo(k, 6);
  });
  it('never rasterizes below the minimum sprite size', () => {
    expect(densityScales(1_000_000, 1080, 3).sizePx).toBe(MIN_SPRITE_PX);
    expect(densityScales(1_000_000, 1080, 3).alphaScale).toBeLessThan(1);
  });
});

describe('buildCandidates', () => {
  it('lists foreground cells in scan order and bounds the cell count', () => {
    const w = 1920, h = 1080;
    const data = new Uint8Array(w * h);
    for (let y = 400; y < 700; y++) for (let x = 900; x < 1000; x++) data[y * w + x] = 255;
    const c = buildCandidates({ width: w, height: h, data }, 128, 1 << 16);
    expect(c.gridW * c.gridH).toBeLessThanOrEqual(1 << 16);
    expect(c.count).toBeGreaterThan(0);
    for (let i = 0; i < c.count; i++) {
      const cx = c.cells[i]! & 0xffff, cy = c.cells[i]! >>> 16;
      const px = Math.min(w - 1, cx * c.stride + (c.stride >> 1)), py = Math.min(h - 1, cy * c.stride + (c.stride >> 1));
      expect(data[py * w + px]).toBe(255);
      if (i > 0) expect(c.cells[i]! > 0 ? cy * c.gridW + cx : 0).toBeGreaterThan(((c.cells[i - 1]! >>> 16) * c.gridW) + (c.cells[i - 1]! & 0xffff));
    }
    // Area fraction is preserved (within one cell row/column of the box edge).
    expect(c.count * c.cellU * c.cellV).toBeCloseTo((100 * 300) / (w * h), 2);
  });
});

describe('SkeletonTracker', () => {
  it('derives joint velocity from source timestamps and holds it across repeated source frames', () => {
    const gen = new SyntheticPose({ fps: 60, sourceFps: 30 });
    const { sx, sy } = imageToWorldScale(16 / 9, 16 / 9, 0);
    const tr = new SkeletonTracker();
    expect(tr.update(gen.at(0), sx, sy)).toBe(true);
    expect(tr.update(gen.at(1), sx, sy)).toBe(false); // same 30 fps source frame
    expect(tr.update(gen.at(2), sx, sy)).toBe(true);
    const v = Array.from(tr.boneVel);
    expect(v.some((x) => Math.abs(x) > 0.01)).toBe(true);
    tr.update(gen.at(3), sx, sy);
    expect(Array.from(tr.boneVel)).toEqual(v);
    expect(tr.bones).toHaveLength(BONE_COUNT * 4);
  });
  it('zeroes velocity and visibility when the person disappears', () => {
    const gen = new SyntheticPose({ fps: 60 });
    const tr = new SkeletonTracker();
    tr.update(gen.at(10), 2, 2);
    tr.update(gen.at(11), 2, 2);
    tr.update(emptyPose(12), 2, 2);
    expect(tr.present).toBe(false);
    expect(tr.boneVel.every((x) => x === 0)).toBe(true);
    expect(tr.boneVis.every((x) => x === 0)).toBe(true);
  });
});

describe('SyntheticPose', () => {
  it('is a pure function of frame index', () => {
    const a = new SyntheticPose({ fps: 60 }).at(123);
    const b = new SyntheticPose({ fps: 60 }).at(123);
    expect(a.landmarks).toEqual(b.landmarks);
    expect(a.mask!.data).toEqual(b.mask!.data);
  });
  it('has no body before startFrame and a plausible mask after', () => {
    const g = new SyntheticPose({ fps: 30, startFrame: 10 });
    expect(g.at(9).present).toBe(false);
    const p = g.at(10);
    expect(p.present).toBe(true);
    const fg = p.mask!.data.reduce((n, v) => n + (v >= 128 ? 1 : 0), 0) / p.mask!.data.length;
    expect(fg).toBeGreaterThan(0.03);
    expect(fg).toBeLessThan(0.3);
  });
});

describe('imageToWorldScale', () => {
  it('contains a landscape source in a portrait frame and covers when asked', () => {
    expect(imageToWorldScale(16 / 9, 9 / 16, 0).sx).toBeCloseTo(2 * 9 / 16);
    expect(imageToWorldScale(16 / 9, 9 / 16, 1).sy).toBe(2);
  });
});
