import { describe, expect, it } from 'vitest';
import { FrameStepper, type StepperSource } from '../../src/offline/frameStepper';

interface Fake {
  ts: number;
  closed: boolean;
}

/** Fake decoded stream with timestamps (us); tracks open items to catch leaks. */
function fakeSource(timestamps: number[], leak = false) {
  let i = 0;
  const all: Fake[] = [];
  const src: StepperSource<Fake> = {
    async next() {
      if (i >= timestamps.length) return null;
      const it = { ts: timestamps[i++]!, closed: false };
      all.push(it);
      return it;
    },
    timestampUs: (it) => it.ts,
    close(it) {
      if (it.closed) throw new Error('double close');
      if (!leak) it.closed = true;
    },
  };
  return { src, all, open: () => all.filter((x) => !x.closed).length };
}

describe('FrameStepper (VFR latest-at-or-before)', () => {
  it('returns null before the first frame', async () => {
    const { src } = fakeSource([100_000, 200_000]);
    const s = new FrameStepper(src);
    expect(await s.at(0)).toBeNull();
    expect(await s.at(99_999)).toBeNull();
    expect((await s.at(100_000))?.ts).toBe(100_000);
  });

  it('picks the latest frame with timestamp <= t on irregular timestamps', async () => {
    // VFR: gaps of 10, 50, 7, 33 ms.
    const ts = [0, 10_000, 60_000, 67_000, 100_000];
    const { src } = fakeSource(ts);
    const s = new FrameStepper(src);
    const q = [0, 9_999, 10_000, 16_667, 33_333, 60_000, 66_999, 67_000, 99_999, 100_000];
    const got = [];
    for (const t of q) got.push((await s.at(t))?.ts);
    expect(got).toEqual([0, 0, 10_000, 10_000, 10_000, 60_000, 60_000, 67_000, 67_000, 100_000]);
  });

  it('holds the last frame after the stream ends', async () => {
    const { src } = fakeSource([0, 33_333]);
    const s = new FrameStepper(src);
    await s.at(0);
    expect((await s.at(10_000_000))?.ts).toBe(33_333);
    expect(s.ended).toBe(true);
    expect((await s.at(20_000_000))?.ts).toBe(33_333);
  });

  it('serial changes only when the frame changes', async () => {
    const { src } = fakeSource([0, 33_333, 66_667]);
    const s = new FrameStepper(src);
    await s.at(0);
    const a = s.serial;
    await s.at(16_667);
    expect(s.serial).toBe(a);
    await s.at(33_333);
    expect(s.serial).toBe(a + 1);
  });

  it('rejects non-monotonic queries', async () => {
    const s = new FrameStepper(fakeSource([0]).src);
    await s.at(10);
    await expect(s.at(5)).rejects.toThrow(RangeError);
  });

  it('holds at most two frames open and closes everything on dispose', async () => {
    const ts = Array.from({ length: 1000 }, (_, i) => i * 16_667);
    const f = fakeSource(ts);
    const s = new FrameStepper(f.src);
    let maxOpen = 0;
    for (let t = 0; t < 20_000_000; t += 8_333) {
      await s.at(t);
      maxOpen = Math.max(maxOpen, f.open());
    }
    expect(maxOpen).toBeLessThanOrEqual(2);
    await s.dispose();
    expect(f.open()).toBe(0);
  });

  it('teeth: a leaking close() is detected by the open-frame accounting', async () => {
    const f = fakeSource(Array.from({ length: 100 }, (_, i) => i * 16_667), true);
    const s = new FrameStepper(f.src);
    for (let t = 0; t < 2_000_000; t += 16_667) await s.at(t);
    await s.dispose();
    expect(f.open()).toBeGreaterThan(2);
  });
});
