import { FEATURE_KEYS, type FeatureKey } from './features';
import { MUSICAL_KEYS, type MusicalKey } from './musical';

/** Bump when the preset shape changes; add a step to migratePreset. */
export const PRESET_VERSION = 1;

/** Mapping source: 'feature.<FeatureKey>' or 'musical.<MusicalKey>'. */
export type MappingSource = `feature.${FeatureKey}` | `musical.${MusicalKey}`;

export const MAPPING_SOURCES: readonly MappingSource[] = [
  ...FEATURE_KEYS.map((k) => `feature.${k}` as const),
  ...MUSICAL_KEYS.map((k) => `musical.${k}` as const),
];

/** Shape applied to the normalized input t in 0..1 before output scaling. */
export type CurveType = 'linear' | 'easeIn' | 'easeOut' | 'exp' | 'log' | 'smoothstep' | 'step' | 'sine';
export const CURVE_TYPES: readonly CurveType[] = ['linear', 'easeIn', 'easeOut', 'exp', 'log', 'smoothstep', 'step', 'sine'];

/** How the mapped value combines with the param's base value. */
export type MappingMode = 'add' | 'multiply' | 'replace';
export const MAPPING_MODES: readonly MappingMode[] = ['add', 'multiply', 'replace'];

/**
 * One routing: source value -> clamp to [inMin, inMax] -> normalize to t ->
 * curve(t) -> lerp(outMin, outMax) -> combine with base param via `mode`.
 */
export interface Mapping {
  readonly source: MappingSource;
  /** Target ParamDef.id. */
  readonly target: string;
  readonly inMin: number;
  readonly inMax: number;
  readonly outMin: number;
  readonly outMax: number;
  readonly curve: CurveType;
  readonly mode: MappingMode;
  /** Optional per-mapping amount 0..1 (default 1). */
  readonly amount?: number;
}

export interface Preset {
  readonly version: typeof PRESET_VERSION;
  readonly name: string;
  /** Simulation seed. Part of the preset so save -> load -> render reproduces hashes (criterion 7). */
  readonly seed: number;
  /** Base param values by ParamDef.id. Missing ids fall back to ParamDef.default. */
  readonly params: Readonly<Record<string, number>>;
  readonly mappings: readonly Mapping[];
}

export type ValidationResult = { ok: true; preset: Preset } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Upgrade older preset JSON to PRESET_VERSION. Stub: only v1 exists. Add one
 * `if (version === n) { ...; version = n + 1 }` step per bump.
 */
export function migratePreset(raw: unknown): unknown {
  return raw;
}

/** Structural validation after migration. Does not check that param ids are registered (the caller owns the registry). */
export function validatePreset(raw: unknown): ValidationResult {
  const data = migratePreset(raw);
  const errors: string[] = [];
  if (!isObj(data)) return { ok: false, errors: ['preset must be an object'] };
  if (data.version !== PRESET_VERSION) errors.push(`unsupported version ${String(data.version)}`);
  if (typeof data.name !== 'string') errors.push('name must be a string');
  if (!Number.isSafeInteger(data.seed)) errors.push('seed must be an integer');
  if (!isObj(data.params)) errors.push('params must be an object');
  else for (const [k, v] of Object.entries(data.params)) if (!isNum(v)) errors.push(`params.${k} must be a finite number`);
  if (!Array.isArray(data.mappings)) errors.push('mappings must be an array');
  else
    data.mappings.forEach((m: unknown, i) => {
      const p = `mappings[${i}]`;
      if (!isObj(m)) return void errors.push(`${p} must be an object`);
      if (!MAPPING_SOURCES.includes(m.source as MappingSource)) errors.push(`${p}.source invalid: ${String(m.source)}`);
      if (typeof m.target !== 'string') errors.push(`${p}.target must be a string`);
      for (const f of ['inMin', 'inMax', 'outMin', 'outMax'] as const) if (!isNum(m[f])) errors.push(`${p}.${f} must be a finite number`);
      if (!CURVE_TYPES.includes(m.curve as CurveType)) errors.push(`${p}.curve invalid: ${String(m.curve)}`);
      if (!MAPPING_MODES.includes(m.mode as MappingMode)) errors.push(`${p}.mode invalid: ${String(m.mode)}`);
      if (m.amount !== undefined && !isNum(m.amount)) errors.push(`${p}.amount must be a finite number`);
    });
  return errors.length ? { ok: false, errors } : { ok: true, preset: data as unknown as Preset };
}
