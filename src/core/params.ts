/**
 * Parameter registry. Modules register the params they read; UI and mapping
 * discover them here. All params are numbers (bools are 0/1, enums are indices).
 *
 * Presets are particle-count independent: values are authored at
 * REFERENCE_PARTICLE_COUNT and the sim rescales density-dependent quantities
 * (point size, alpha, force strength) itself. Params never encode a count.
 */

export const REFERENCE_PARTICLE_COUNT = 100_000;

export type ParamKind = 'float' | 'int' | 'bool' | 'enum';

export interface ParamDef {
  /** Stable dotted id, namespaced by module, e.g. 'particles.spring'. Never rename without a preset migration. */
  readonly id: string;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly default: number;
  /** UI grouping, e.g. 'Particles', 'Post'. */
  readonly group: string;
  readonly kind?: ParamKind;
  readonly step?: number;
  /** Labels for kind 'enum'; value is the index. */
  readonly options?: readonly string[];
}

/** Final per-frame param values after mappings are applied. Keyed by ParamDef.id. */
export type ResolvedParams = Readonly<Record<string, number>>;

export class ParamRegistry {
  private readonly defs = new Map<string, ParamDef>();

  register(...defs: ParamDef[]): void {
    for (const d of defs) {
      if (this.defs.has(d.id)) throw new Error(`duplicate param id: ${d.id}`);
      if (!(d.min <= d.default && d.default <= d.max)) throw new RangeError(`param ${d.id}: default outside [min, max]`);
      this.defs.set(d.id, d);
    }
  }

  get(id: string): ParamDef | undefined {
    return this.defs.get(id);
  }

  /** All defs in registration order. */
  list(): ParamDef[] {
    return [...this.defs.values()];
  }

  defaults(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const d of this.defs.values()) out[d.id] = d.default;
    return out;
  }

  /** Clamp to [min, max] (and round for int/bool/enum). Unknown ids pass through unchanged. */
  clamp(id: string, value: number): number {
    const d = this.defs.get(id);
    if (!d) return value;
    let v = Math.min(d.max, Math.max(d.min, value));
    if (d.kind === 'int' || d.kind === 'bool' || d.kind === 'enum') v = Math.round(v);
    return v;
  }
}
