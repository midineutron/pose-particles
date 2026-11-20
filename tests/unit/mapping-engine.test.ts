import { describe, expect, it } from 'vitest';
import { NO_MUSICAL_TIME, ParamRegistry, ZERO_FEATURES, musicalTimeFromBeat, type FeatureFrame } from '../../src/core';
import { MAPPING_CURVES, applyCurve, evaluateMapping, normalizeInput, resolveParams, type MappingDef } from '../../src/mapping';

const reg = (): ParamRegistry => {
  const r = new ParamRegistry();
  r.register(
    { id: 'p.a', label: 'A', min: 0, max: 10, default: 2, group: 'G' },
    { id: 'p.b', label: 'B', min: -1, max: 1, default: 0, group: 'G' },
    { id: 'p.i', label: 'I', min: 0, max: 5, default: 1, group: 'G', kind: 'int' },
  );
  return r;
};

const m = (over: Partial<MappingDef>): MappingDef => ({
  source: 'feature.low', target: 'p.a', inMin: 0, inMax: 1, outMin: 0, outMax: 1, curve: 'linear', mode: 'add', ...over,
});

const feats = (over: Partial<FeatureFrame>): FeatureFrame => ({ ...ZERO_FEATURES, ...over });
const inputs = (over: Partial<FeatureFrame>, beat = 0) => ({ features: feats(over), musical: musicalTimeFromBeat(beat, 120, 4) });

describe('curves', () => {
  const expected: Record<string, [number, number, number]> = {
    // [f(0), f(0.25), f(1)]
    linear: [0, 0.25, 1],
    easeIn: [0, 0.0625, 1],
    easeOut: [0, 0.4375, 1],
    exp: [0, (Math.E - 1) / (Math.exp(4) - 1), 1],
    log: [0, Math.log1p((Math.exp(4) - 1) * 0.25) / 4, 1],
    smoothstep: [0, 0.15625, 1],
    step: [0, 0, 1],
    sine: [0, 0.5, 0],
  };
  it('covers every curve', () => expect([...MAPPING_CURVES].sort()).toEqual(Object.keys(expected).sort()));
  it.each(Object.entries(expected))('%s', (curve, [a, b, c]) => {
    const f = (t: number) => applyCurve(curve as MappingDef['curve'], t);
    expect(f(0)).toBeCloseTo(a, 12);
    expect(f(0.25)).toBeCloseTo(b, 12);
    expect(f(1)).toBeCloseTo(c, 12);
    // input is clamped to [0, 1]
    expect(f(-3)).toBe(f(0));
    expect(f(7)).toBe(f(1));
  });
  it('step threshold is inclusive at 0.5; sine peaks at 0.5; exp and log are inverses', () => {
    expect(applyCurve('step', 0.4999)).toBe(0);
    expect(applyCurve('step', 0.5)).toBe(1);
    expect(applyCurve('sine', 0.5)).toBe(1);
    for (const t of [0.1, 0.3, 0.7]) expect(applyCurve('log', applyCurve('exp', t))).toBeCloseTo(t, 12);
  });
});

describe('ranges', () => {
  it('normalizes, clamps, inverts and thresholds', () => {
    expect(normalizeInput(0.5, 0.25, 0.75)).toBe(0.5);
    expect(normalizeInput(0.1, 0.25, 0.75)).toBe(0);
    expect(normalizeInput(0.9, 0.25, 0.75)).toBe(1);
    expect(normalizeInput(0.25, 1, 0)).toBe(0.75); // inverted
    expect(normalizeInput(0.3, 0.3, 0.3)).toBe(1);
    expect(normalizeInput(0.29, 0.3, 0.3)).toBe(0);
  });
  it('maps onto [outMin, outMax], including reversed outputs', () => {
    expect(evaluateMapping(m({ outMin: 2, outMax: 6 }), inputs({ low: 0.25 })).output).toBe(3);
    expect(evaluateMapping(m({ outMin: 6, outMax: 2 }), inputs({ low: 0.25 })).output).toBe(5);
  });
  it('reads musical phase sources', () => {
    const e = evaluateMapping(m({ source: 'musical.barPhase' }), inputs({}, 5));
    expect(e.input).toBeCloseTo(0.25);
  });
});

describe('resolveParams', () => {
  const r = reg();
  const resolve = (mappings: MappingDef[], params: Record<string, number> = {}, f: Partial<FeatureFrame> = { low: 0.5 }) =>
    resolveParams(r, { params, mappings, ...inputs(f) });

  it('falls back to defaults, applies preset params, clamps to ParamDef ranges', () => {
    expect(resolve([])).toEqual({ 'p.a': 2, 'p.b': 0, 'p.i': 1 });
    expect(resolve([], { 'p.a': 4, 'p.b': 9 })).toMatchObject({ 'p.a': 4, 'p.b': 1 });
    expect(resolve([m({ outMax: 100 })])['p.a']).toBe(10);
    expect(resolve([m({ target: 'p.i', outMax: 3 })])['p.i']).toBe(3); // 1 + 1.5 = 2.5 -> rounded int
  });

  it('add, multiply, replace and amount', () => {
    expect(resolve([m({ mode: 'add' })])['p.a']).toBe(2.5);
    expect(resolve([m({ mode: 'multiply', outMin: 0, outMax: 4 })])['p.a']).toBe(4);
    expect(resolve([m({ mode: 'replace', outMax: 8 })])['p.a']).toBe(4);
    expect(resolve([m({ mode: 'add', amount: 0.5 })])['p.a']).toBe(2.25);
    expect(resolve([m({ mode: 'multiply', outMin: 0, outMax: 4, amount: 0.5 })])['p.a']).toBe(3); // 2 * lerp(1, 2, .5)
    expect(resolve([m({ mode: 'replace', outMax: 8, amount: 0.5 })])['p.a']).toBe(3); // lerp(2, 4, .5)
    expect(resolve([m({ amount: 5 })])['p.a']).toBe(2.5); // amount clamped to 1
  });

  it('combines multiple mappings as mean(replace) * prod(multiply) + sum(add), independent of order', () => {
    const ms = [
      m({ mode: 'add', outMax: 2 }), // +1
      m({ mode: 'replace', outMax: 8 }), // 4
      m({ mode: 'multiply', outMin: 1, outMax: 2 }), // *1.5
      m({ mode: 'replace', outMax: 4 }), // 2
      m({ mode: 'add', outMax: 1 }), // +0.5
    ];
    const want = ((4 + 2) / 2) * 1.5 + 1 + 0.5;
    expect(resolve(ms)['p.a']).toBe(want);
    expect(resolve([...ms].reverse())['p.a']).toBe(want);
    expect(resolve([ms[2]!, ms[0]!, ms[4]!, ms[1]!, ms[3]!])['p.a']).toBe(want);
  });

  it('keeps unknown params and mapping targets unclamped', () => {
    const out = resolve([m({ target: 'later.x', outMax: 50 })], { 'later.x': 1, 'later.y': 99 });
    expect(out['later.x']).toBe(26);
    expect(out['later.y']).toBe(99);
  });

  it('is pure: same inputs give identical output, no state carried between calls', () => {
    const ms = [m({ curve: 'exp' }), m({ source: 'musical.beatPhase', curve: 'sine', mode: 'multiply' })];
    const a = resolveParams(r, { params: {}, mappings: ms, features: feats({ low: 0.3 }), musical: NO_MUSICAL_TIME });
    resolve(ms, {}, { low: 0.9 });
    const b = resolveParams(r, { params: {}, mappings: ms, features: feats({ low: 0.3 }), musical: NO_MUSICAL_TIME });
    expect(b).toEqual(a);
  });
});
