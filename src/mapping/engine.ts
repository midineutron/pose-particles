/**
 * Mapping engine: (registry, preset params, mappings, FeatureFrame,
 * MusicalTime) -> ResolvedParams. Pure and deterministic; no clocks, no
 * randomness, no hidden state.
 *
 * Per mapping: read source -> normalize to t over [inMin, inMax] (clamped;
 * inMin > inMax inverts) -> curve(t) -> lerp(outMin, outMax) -> combine.
 *
 * Combining several mappings onto one param (order-independent by
 * construction; evaluated in array order so results are also bit-stable):
 *
 *   base     = preset.params[id] ?? ParamDef.default ?? 0
 *   replaced = mean over 'replace' mappings of lerp(base, out, amount), or base if none
 *   scale    = product over 'multiply' mappings of lerp(1, out, amount)
 *   offset   = sum over 'add' mappings of out * amount
 *   value    = clamp(replaced * scale + offset)   (ParamDef range; int/bool/enum rounded)
 *
 * amount is clamped to [0, 1] and defaults to 1. Targets unknown to the
 * registry are still resolved (no clamping) so params registered later by
 * other modules keep working.
 */
import type { FeatureFrame, Mapping, MappingSource, MusicalTime, ParamRegistry, ResolvedParams } from '../core';
import { applyCurve, type MappingCurve } from './curves';

/** A Mapping whose curve may be one of the engine's extra curves. */
export type MappingDef = Omit<Mapping, 'curve'> & { readonly curve: MappingCurve };

export interface MappingInputs {
  readonly features: FeatureFrame;
  readonly musical: MusicalTime;
}

/** Raw source value for a mapping source key. Unknown keys read 0. */
export function readSource(source: MappingSource, { features, musical }: MappingInputs): number {
  const dot = source.indexOf('.');
  const ns = source.slice(0, dot);
  const key = source.slice(dot + 1);
  const rec = (ns === 'feature' ? features : ns === 'musical' ? musical : undefined) as Record<string, unknown> | undefined;
  const v = rec?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Normalize `v` over [inMin, inMax] to [0, 1]. Degenerate range acts as a threshold at inMin. */
export function normalizeInput(v: number, inMin: number, inMax: number): number {
  if (inMin === inMax) return v >= inMin ? 1 : 0;
  const t = (v - inMin) / (inMax - inMin);
  return t <= 0 ? 0 : t >= 1 ? 1 : t;
}

export interface MappingEval {
  /** Raw source value. */
  readonly input: number;
  /** Normalized input in [0, 1]. */
  readonly t: number;
  /** curve(t) in [0, 1]. */
  readonly shaped: number;
  /** lerp(outMin, outMax, shaped): the value fed into the combine step. */
  readonly output: number;
}

export function evaluateMapping(m: MappingDef, inputs: MappingInputs): MappingEval {
  const input = readSource(m.source, inputs);
  const t = normalizeInput(input, m.inMin, m.inMax);
  const shaped = applyCurve(m.curve, t);
  return { input, t, shaped, output: m.outMin + (m.outMax - m.outMin) * shaped };
}

const lerp = (a: number, b: number, k: number): number => a + (b - a) * k;
const amountOf = (m: MappingDef): number => {
  const a = m.amount ?? 1;
  return a <= 0 ? 0 : a >= 1 ? 1 : a;
};

export interface ResolveInput extends MappingInputs {
  readonly params: Readonly<Record<string, number>>;
  readonly mappings: readonly MappingDef[];
}

/**
 * Resolve every param for one frame. Output contains every registered id,
 * every preset param id (registered or not) and every mapping target.
 */
export function resolveParams(registry: ParamRegistry, input: ResolveInput): ResolvedParams {
  const out: Record<string, number> = registry.defaults();
  for (const [id, v] of Object.entries(input.params)) out[id] = registry.clamp(id, v);

  const acc = new Map<string, { replaceSum: number; replaceN: number; scale: number; offset: number }>();
  for (const m of input.mappings) {
    let a = acc.get(m.target);
    if (!a) acc.set(m.target, (a = { replaceSum: 0, replaceN: 0, scale: 1, offset: 0 }));
    const k = amountOf(m);
    const { output } = evaluateMapping(m, input);
    const base = input.params[m.target] ?? registry.get(m.target)?.default ?? 0;
    if (m.mode === 'replace') {
      a.replaceSum += lerp(base, output, k);
      a.replaceN++;
    } else if (m.mode === 'multiply') a.scale *= lerp(1, output, k);
    else a.offset += output * k;
  }
  for (const [id, a] of acc) {
    const base = input.params[id] ?? registry.get(id)?.default ?? 0;
    const replaced = a.replaceN ? a.replaceSum / a.replaceN : base;
    out[id] = registry.clamp(id, replaced * a.scale + a.offset);
  }
  return out;
}
