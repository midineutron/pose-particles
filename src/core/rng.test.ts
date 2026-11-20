import { describe, expect, it } from 'vitest';
import { Rng, deriveSeed } from './rng';

describe('Rng', () => {
  it('is deterministic for a seed', () => {
    const a = new Rng(42);
    const b = new Rng(42);
    const sa = Array.from({ length: 1000 }, () => a.nextU32());
    const sb = Array.from({ length: 1000 }, () => b.nextU32());
    expect(sa).toEqual(sb);
  });

  it('matches the reference mulberry32 sequence', () => {
    const r = new Rng(0);
    expect([r.nextU32(), r.nextU32(), r.nextU32()]).toEqual([1144304738, 1416247, 958946056]);
  });

  it('differs across seeds', () => {
    expect(new Rng(1).nextU32()).not.toBe(new Rng(2).nextU32());
  });

  it('next() stays in [0, 1) and is roughly uniform', () => {
    const r = new Rng(7);
    const bins = new Array<number>(10).fill(0);
    for (let i = 0; i < 100_000; i++) {
      const v = r.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      bins[Math.floor(v * 10)]!++;
    }
    for (const b of bins) expect(Math.abs(b - 10_000)).toBeLessThan(500);
  });

  it('int() respects bounds', () => {
    const r = new Rng(3);
    for (let i = 0; i < 10_000; i++) {
      const v = r.int(-3, 4);
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(-3);
      expect(v).toBeLessThan(4);
    }
  });

  it('fork() is independent and does not advance the parent', () => {
    const a = new Rng(9);
    const b = new Rng(9);
    const child = a.fork(1);
    expect(a.nextU32()).toBe(b.nextU32());
    expect(child.nextU32()).not.toBe(new Rng(9).fork(2).nextU32());
  });

  it('state round-trips', () => {
    const r = new Rng(5);
    r.nextU32();
    const s = r.getState();
    const x = r.nextU32();
    r.setState(s);
    expect(r.nextU32()).toBe(x);
  });

  it('deriveSeed is stable and stream-sensitive', () => {
    expect(deriveSeed(1, 0)).toBe(deriveSeed(1, 0));
    expect(deriveSeed(1, 0)).not.toBe(deriveSeed(1, 1));
    expect(deriveSeed(1, 0)).not.toBe(deriveSeed(2, 0));
  });
});
