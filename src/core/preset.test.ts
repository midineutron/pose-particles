import { describe, expect, it } from 'vitest';
import { PRESET_VERSION, validatePreset, type Preset } from './preset';
import { ParamRegistry } from './params';
import { musicalTimeFromBeat } from './musical';

const good: Preset = {
  version: PRESET_VERSION,
  name: 'test',
  seed: 1234,
  params: { 'particles.spring': 0.5 },
  mappings: [
    { source: 'feature.low', target: 'particles.spring', inMin: 0, inMax: 1, outMin: 0, outMax: 2, curve: 'exp', mode: 'add' },
  ],
};

describe('validatePreset', () => {
  it('accepts a valid preset and survives a JSON round trip', () => {
    const r = validatePreset(JSON.parse(JSON.stringify(good)));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.preset).toEqual(good);
  });

  it('reports structural errors', () => {
    const r = validatePreset({ ...good, seed: 1.5, mappings: [{ ...good.mappings[0], source: 'feature.bass', curve: 'cubic' }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(3);
  });

  it('rejects unknown versions', () => {
    expect(validatePreset({ ...good, version: 99 }).ok).toBe(false);
  });
});

describe('ParamRegistry', () => {
  it('registers, defaults and clamps', () => {
    const reg = new ParamRegistry();
    reg.register(
      { id: 'a', label: 'A', min: 0, max: 1, default: 0.5, group: 'G' },
      { id: 'b', label: 'B', min: 0, max: 3, default: 1, group: 'G', kind: 'enum', options: ['w', 'x', 'y', 'z'] },
    );
    expect(reg.defaults()).toEqual({ a: 0.5, b: 1 });
    expect(reg.clamp('a', 2)).toBe(1);
    expect(reg.clamp('b', 1.6)).toBe(2);
    expect(() => reg.register({ id: 'a', label: 'A', min: 0, max: 1, default: 0, group: 'G' })).toThrow();
  });
});

describe('musicalTimeFromBeat', () => {
  it('derives bar and phases', () => {
    const m = musicalTimeFromBeat(5.25, 120, 4);
    expect(m.bar).toBe(1);
    expect(m.beatPhase).toBeCloseTo(0.25);
    expect(m.barPhase).toBeCloseTo(1.25 / 4);
  });

  it('handles negative beats before the downbeat', () => {
    const m = musicalTimeFromBeat(-0.5, 120, 4);
    expect(m.bar).toBe(-1);
    expect(m.beatPhase).toBeCloseTo(0.5);
    expect(m.barPhase).toBeCloseTo(3.5 / 4);
  });
});
