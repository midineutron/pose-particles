/**
 * Param controls generated from the ParamRegistry, one folder per ParamDef.group
 * (registration order). Preset params unknown to the registry are shown in an
 * "Unregistered" folder so they stay visible and editable.
 */
import type { ContainerApi } from '@tweakpane/core';
import type { FolderApi } from 'tweakpane';
import type { ParamDef, ParamRegistry } from '../core';
import type { UiStore } from './store';

export function enumOptions(d: ParamDef): Record<string, number> {
  if (d.kind === 'bool') return { off: 0, on: 1 };
  const out: Record<string, number> = {};
  (d.options ?? []).forEach((label, i) => (out[label] = i));
  return out;
}

export class ParamsPanel {
  private folders: FolderApi[] = [];
  /** Values bound to the controls; mirrors registry defaults overlaid with preset params. */
  private values: Record<string, number> = {};

  constructor(
    private readonly root: ContainerApi,
    private readonly registry: ParamRegistry,
    private readonly store: UiStore,
  ) {
    this.rebuild();
  }

  rebuild(): void {
    for (const f of this.folders) f.dispose();
    this.folders = [];
    const params = this.store.preset.params;
    this.values = { ...this.registry.defaults(), ...params };

    const groups = new Map<string, ParamDef[]>();
    for (const d of this.registry.list()) {
      const g = groups.get(d.group) ?? [];
      g.push(d);
      groups.set(d.group, g);
    }
    for (const [group, defs] of groups) {
      const folder = this.root.addFolder({ title: group, expanded: true });
      this.folders.push(folder);
      for (const d of defs) {
        const opts =
          d.kind === 'enum' || d.kind === 'bool'
            ? { label: d.label, options: enumOptions(d) }
            : { label: d.label, min: d.min, max: d.max, step: d.step ?? (d.kind === 'int' ? 1 : undefined) };
        folder.addBinding(this.values, d.id, opts).on('change', (ev) => this.set(d.id, ev.value as number));
      }
    }

    const unknown = Object.keys(params).filter((id) => !this.registry.get(id)).sort();
    if (unknown.length) {
      const folder = this.root.addFolder({ title: 'Unregistered', expanded: false });
      this.folders.push(folder);
      for (const id of unknown) folder.addBinding(this.values, id, { label: id }).on('change', (ev) => this.set(id, ev.value as number));
    }
  }

  private set(id: string, v: number): void {
    this.store.preset.params[id] = this.registry.clamp(id, v);
    this.store.emit('params');
  }
}
