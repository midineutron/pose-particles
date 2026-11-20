/**
 * Preset JSON load/save and a key-value preset library.
 *
 * Lossless by design: params whose ids are not (yet) registered are kept
 * verbatim, unknown top-level and per-mapping fields are carried through, and
 * JSON numbers round-trip doubles exactly. So save -> load -> resolve is
 * bit-identical (criterion 7). JSON cannot represent -0, so -0 is
 * canonicalized to 0 on save.
 */
import { PRESET_VERSION, validatePreset, type Preset, type ValidationResult } from '../core';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const canon = (n: number): number => (Object.is(n, -0) ? 0 : n);

/** Canonical JSON-ready object: known fields first in a fixed order, unknown fields preserved after. */
export function toPresetJson(p: Preset): Record<string, unknown> {
  const { version, name, seed, params, mappings, ...extra } = p;
  const outParams: Record<string, number> = {};
  for (const id of Object.keys(params).sort()) outParams[id] = canon(params[id]!);
  return {
    version,
    name,
    seed,
    params: outParams,
    mappings: mappings.map((m) => {
      const { source, target, inMin, inMax, outMin, outMax, curve, mode, amount, ...rest } = m;
      return {
        source,
        target,
        inMin: canon(inMin),
        inMax: canon(inMax),
        outMin: canon(outMin),
        outMax: canon(outMax),
        curve,
        mode,
        ...(amount === undefined ? {} : { amount: canon(amount) }),
        ...rest,
      };
    }),
    ...extra,
  };
}

export function serializePreset(p: Preset): string {
  return JSON.stringify(toPresetJson(p), null, 2);
}

export function parsePreset(text: string): ValidationResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, errors: [`invalid JSON: ${(e as Error).message}`] };
  }
  return validatePreset(raw);
}

/** Empty preset at the current version. */
export function emptyPreset(name = 'untitled', seed = 1): Preset {
  return { version: PRESET_VERSION, name, seed, params: {}, mappings: [] };
}

/** Subset of the Web Storage API, so tests can pass an in-memory store. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const LIBRARY_KEY = 'pose-particles.presets.v1';

/** Named presets persisted as one JSON object in a KeyValueStore (localStorage in the app). */
export class PresetLibrary {
  constructor(
    private readonly store: KeyValueStore,
    private readonly key = LIBRARY_KEY,
  ) {}

  private read(): Record<string, unknown> {
    const text = this.store.getItem(this.key);
    if (!text) return {};
    try {
      const v: unknown = JSON.parse(text);
      return isObj(v) ? v : {};
    } catch {
      return {};
    }
  }

  private write(all: Record<string, unknown>): void {
    this.store.setItem(this.key, JSON.stringify(all));
  }

  /** Stored preset names, sorted. */
  names(): string[] {
    return Object.keys(this.read()).sort();
  }

  /** Save under preset.name, replacing any existing entry. */
  save(p: Preset): void {
    const all = this.read();
    all[p.name] = toPresetJson(p);
    this.write(all);
  }

  load(name: string): ValidationResult {
    const all = this.read();
    if (!(name in all)) return { ok: false, errors: [`no preset named ${name}`] };
    return validatePreset(all[name]);
  }

  remove(name: string): void {
    const all = this.read();
    delete all[name];
    this.write(all);
  }
}
