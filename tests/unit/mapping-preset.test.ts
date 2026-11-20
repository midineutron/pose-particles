import { describe, expect, it } from 'vitest';
import { PRESET_VERSION, ParamRegistry, makeFrameClock, migratePreset, musicalTimeFromBeat, type FeatureFrame, type ResolvedParams } from '../../src/core';
import {
  BUILTIN_PRESETS,
  PresetLibrary,
  parsePreset,
  resolveParams,
  serializePreset,
  toPresetJson,
  validateMappingPreset,
  type KeyValueStore,
  type MappingPreset,
} from '../../src/mapping';

const registry = (): ParamRegistry => {
  const r = new ParamRegistry();
  r.register(
    { id: 'particles.spring', label: 'Spring', min: 0, max: 1, default: 0.5, group: 'Particles' },
    { id: 'particles.pointSize', label: 'Size', min: 0.1, max: 4, default: 1, group: 'Particles' },
    { id: 'post.bloom', label: 'Bloom', min: 0, max: 2, default: 0.3, group: 'Post' },
  );
  return r;
};

/** Deterministic pseudo-random feature frames (no Math.random). */
function frames(n: number): { features: FeatureFrame; beat: number }[] {
  const out = [];
  let s = 12345;
  const next = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let f = 0; f < n; f++) {
    const clock = makeFrameClock(f, 60);
    out.push({ features: { low: next(), mid: next(), high: next(), onset: next(), loudness: next() }, beat: clock.timeSec * 2.1 + 0.37 });
  }
  return out;
}

const full: MappingPreset = {
  version: PRESET_VERSION,
  name: 'full',
  seed: 987654321,
  params: { 'particles.spring': 0.1 + 0.2, 'post.bloom': 1 / 3, 'unregistered.thing': 7.123456789012345 },
  mappings: [
    { source: 'feature.low', target: 'particles.spring', inMin: 0.13, inMax: 0.87, outMin: -0.2, outMax: 0.9, curve: 'exp', mode: 'add', amount: 0.7 },
    { source: 'musical.beatPhase', target: 'particles.pointSize', inMin: 0, inMax: 1, outMin: 0.8, outMax: 1.3, curve: 'sine', mode: 'multiply' },
    { source: 'feature.onset', target: 'post.bloom', inMin: 1, inMax: 0, outMin: 0, outMax: Math.PI / 3, curve: 'easeOut', mode: 'replace', amount: 0.55 },
    { source: 'feature.high', target: 'unregistered.thing', inMin: 0, inMax: 1, outMin: 0, outMax: 3, curve: 'log', mode: 'add' },
    { source: 'feature.mid', target: 'particles.spring', inMin: 0.2, inMax: 0.4, outMin: 0.5, outMax: 1.5, curve: 'smoothstep', mode: 'multiply', amount: 0.33 },
  ],
};

const resolveAll = (p: MappingPreset, r = registry()): ResolvedParams[] =>
  frames(240).map(({ features, beat }) => resolveParams(r, { params: p.params, mappings: p.mappings, features, musical: musicalTimeFromBeat(beat, 126, 4) }));

/** Bit-level comparison (Object.is distinguishes -0 and NaN, unlike ===). */
function bitIdentical(a: ResolvedParams[], b: ResolvedParams[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((fa, i) => {
    const fb = b[i]!;
    const ka = Object.keys(fa).sort();
    const kb = Object.keys(fb).sort();
    return ka.join() === kb.join() && ka.every((k) => Object.is(fa[k], fb[k]));
  });
}

function roundTrip(p: MappingPreset, serialize: (p: MappingPreset) => string = serializePreset): MappingPreset {
  const r = parsePreset(serialize(p));
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.preset;
}

describe('preset round trip (criterion 7 support)', () => {
  it('save -> load is lossless', () => {
    expect(roundTrip(full)).toEqual(full);
  });

  it('save -> load -> resolve is bit-identical over a frame sequence', () => {
    expect(bitIdentical(resolveAll(roundTrip(full)), resolveAll(full))).toBe(true);
  });

  it('every builtin round-trips and validates', () => {
    for (const p of BUILTIN_PRESETS) {
      expect(roundTrip(p)).toEqual(p);
      expect(bitIdentical(resolveAll(roundTrip(p)), resolveAll(p))).toBe(true);
    }
    expect(BUILTIN_PRESETS.length).toBeGreaterThanOrEqual(2);
  });

  it('via the localStorage library', () => {
    const mem = new Map<string, string>();
    const store: KeyValueStore = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) };
    const lib = new PresetLibrary(store);
    lib.save(full);
    lib.save({ ...full, name: 'other' });
    expect(lib.names()).toEqual(['full', 'other']);
    const r = new PresetLibrary(store).load('full');
    expect(r.ok && bitIdentical(resolveAll(r.preset), resolveAll(full))).toBe(true);
    lib.remove('other');
    expect(lib.names()).toEqual(['full']);
    expect(lib.load('missing').ok).toBe(false);
  });

  it('carries unknown top-level and mapping fields through', () => {
    const extra = { ...full, futureField: { a: 1 }, mappings: [{ ...full.mappings[0]!, futureMappingField: 'x' }] } as unknown as MappingPreset;
    expect(roundTrip(extra)).toEqual(extra);
  });

  it('teeth: a serializer that drops a field is caught by the round-trip checks', () => {
    const dropsAmount = (p: MappingPreset) =>
      JSON.stringify({ ...toPresetJson(p), mappings: p.mappings.map(({ amount: _a, ...m }) => m) });
    const dropsUnknownParams = (p: MappingPreset) =>
      JSON.stringify({ ...toPresetJson(p), params: Object.fromEntries(Object.entries(p.params).filter(([k]) => !k.startsWith('unregistered.'))) });
    for (const bad of [dropsAmount, dropsUnknownParams]) {
      const loaded = roundTrip(full, bad);
      expect(loaded).not.toEqual(full);
      expect(bitIdentical(resolveAll(loaded), resolveAll(full))).toBe(false);
    }
  });
});

describe('unknown params', () => {
  it('are preserved on load and resolve once registered later', () => {
    const loaded = roundTrip(full);
    expect(loaded.params['unregistered.thing']).toBe(full.params['unregistered.thing']);
    const r = registry();
    r.register({ id: 'unregistered.thing', label: 'Late', min: 0, max: 5, default: 0, group: 'Late' });
    const f = resolveAll(loaded, r)[0]!;
    expect(f['unregistered.thing']).toBeLessThanOrEqual(5); // now clamped to its def
  });
});

describe('validation and migration', () => {
  it('migratePreset is the identity for current-version presets (stub)', () => {
    const raw = JSON.parse(serializePreset(full));
    expect(migratePreset(raw)).toBe(raw);
  });

  it('accepts the extra curves but still rejects unknown ones and bad structure', () => {
    expect(validateMappingPreset(toPresetJson(full)).ok).toBe(true);
    const bad = validateMappingPreset({ ...toPresetJson(full), mappings: [{ ...full.mappings[0], curve: 'cubic' }] });
    expect(bad.ok).toBe(false);
    expect(validateMappingPreset({ ...toPresetJson(full), version: 99 }).ok).toBe(false);
    expect(parsePreset('{not json').ok).toBe(false);
  });

  it('canonicalizes -0 to 0 on save', () => {
    const p = { ...full, params: { 'particles.spring': -0 } };
    expect(Object.is(roundTrip(p).params['particles.spring'], 0)).toBe(true);
  });
});
