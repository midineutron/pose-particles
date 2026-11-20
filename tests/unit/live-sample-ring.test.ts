import { afterEach, describe, expect, it, vi } from 'vitest';
import { SampleRing } from '../../src/live/sampleRing';

describe('SampleRing', () => {
  afterEach(() => vi.restoreAllMocks());

  it('percentile over the stored window', () => {
    const r = new SampleRing(4);
    expect(r.percentile(50)).toBeNaN();
    for (const v of [5, 1, 4, 2, 3]) r.push(v); // 5 falls out of the window
    expect(r.values().sort()).toEqual([1, 2, 3, 4]);
    expect(r.percentile(0)).toBe(1);
    expect(r.percentile(50)).toBe(3);
    expect(r.percentile(99)).toBe(4);
  });

  it('sorts once per batch of pushes, not once per query', () => {
    const r = new SampleRing(1000);
    for (let i = 0; i < 1000; i++) r.push((i * 7919) % 1000);
    const sorts = vi.spyOn(Float64Array.prototype, 'sort');
    const arraySorts = vi.spyOn(Array.prototype, 'sort');
    expect(r.percentile(50)).toBe(500);
    expect(r.percentile(99)).toBe(990);
    expect(sorts.mock.calls.length + arraySorts.mock.calls.length).toBe(1);
    r.push(-1);
    expect(r.percentile(0)).toBe(-1);
    expect(sorts.mock.calls.length + arraySorts.mock.calls.length).toBe(2);
  });
});
