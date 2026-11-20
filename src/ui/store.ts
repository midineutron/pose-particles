/**
 * Editable UI state: the working preset and the offline musical-time fields.
 * Panels mutate it through these methods and subscribe to changes; the frame
 * loop reads snapshot() / resolve inputs from it.
 */
import { PRESET_VERSION } from '../core';
import type { MappingDef, MappingPreset } from '../mapping';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type EditableMapping = Mutable<MappingDef>;

export interface EditablePreset {
  name: string;
  seed: number;
  params: Record<string, number>;
  mappings: EditableMapping[];
  /** Unknown top-level preset fields, carried through untouched. */
  extra: Record<string, unknown>;
}

/** Manual tempo for offline renders (consumed by time/'s offline MusicalTime source). */
export interface MusicalSettings {
  bpm: number;
  downbeatOffsetMs: number;
  beatsPerBar: number;
}

export type ChangeKind = 'preset' | 'params' | 'mappings' | 'musical';

export class UiStore {
  preset: EditablePreset;
  readonly musical: MusicalSettings = { bpm: 120, downbeatOffsetMs: 0, beatsPerBar: 4 };
  private readonly listeners = new Set<(kind: ChangeKind) => void>();

  constructor(initial: MappingPreset) {
    this.preset = UiStore.toEditable(initial);
  }

  static toEditable(p: MappingPreset): EditablePreset {
    const { version: _v, name, seed, params, mappings, ...extra } = structuredClone(p) as MappingPreset & Record<string, unknown>;
    return { name, seed, params: { ...params }, mappings: mappings.map((m) => ({ ...m })), extra };
  }

  /** Immutable snapshot in preset form (deep copy). */
  snapshot(): MappingPreset {
    const p = structuredClone(this.preset);
    return { version: PRESET_VERSION, name: p.name, seed: p.seed, params: p.params, mappings: p.mappings, ...p.extra };
  }

  load(p: MappingPreset): void {
    this.preset = UiStore.toEditable(p);
    this.emit('preset');
  }

  onChange(fn: (kind: ChangeKind) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(kind: ChangeKind): void {
    for (const fn of this.listeners) fn(kind);
  }
}
