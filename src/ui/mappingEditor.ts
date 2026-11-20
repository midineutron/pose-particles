/**
 * Mapping editor: add / remove routings, pick source, target, ranges, curve,
 * mode and amount, with a live input -> output meter per mapping. Call
 * updateMeters() once per displayed frame with that frame's inputs.
 */
import type { ContainerApi } from '@tweakpane/core';
import type { FolderApi } from 'tweakpane';
import { CURVE_TYPES, MAPPING_MODES, MAPPING_SOURCES, type ParamRegistry } from '../core';
import { evaluateMapping, type MappingInputs } from '../mapping';
import type { EditableMapping, UiStore } from './store';

const asOptions = (xs: readonly string[]): Record<string, string> => Object.fromEntries(xs.map((x) => [x, x]));

interface Meter {
  input: number;
  output: number;
}

export class MappingEditor {
  private folder: FolderApi;
  private meters: Meter[] = [];
  /** Index of a mapping to show expanded after the next rebuild (the one just added). */
  private focus = -1;

  constructor(
    private readonly root: ContainerApi,
    private readonly registry: ParamRegistry,
    private readonly store: UiStore,
  ) {
    this.folder = this.root.addFolder({ title: 'Mappings', expanded: true });
    this.rebuild();
  }

  /** Target choices: registered params plus any target or param the preset references. */
  private targets(): string[] {
    const ids = new Set(this.registry.list().map((d) => d.id));
    for (const id of Object.keys(this.store.preset.params)) ids.add(id);
    for (const m of this.store.preset.mappings) ids.add(m.target);
    return [...ids];
  }

  private defaultMapping(): EditableMapping {
    const def = this.registry.list()[0];
    return {
      source: 'feature.low',
      target: def?.id ?? this.targets()[0] ?? 'unset',
      inMin: 0,
      inMax: 1,
      outMin: 0,
      outMax: def ? def.max - def.min : 1,
      curve: 'linear',
      mode: 'add',
      amount: 1,
    };
  }

  rebuild(): void {
    this.folder.dispose();
    this.folder = this.root.addFolder({ title: 'Mappings', expanded: true });
    const mappings = this.store.preset.mappings;
    this.meters = mappings.map(() => ({ input: 0, output: 0 }));

    this.folder.addButton({ title: 'Add mapping' }).on('click', () => {
      mappings.push(this.defaultMapping());
      this.focus = mappings.length - 1;
      this.changed(true);
    });

    const targets = asOptions(this.targets());
    mappings.forEach((m, i) => {
      const f = this.folder.addFolder({ title: `${i + 1}. ${m.source} -> ${m.target}`, expanded: mappings.length <= 3 || i === this.focus });
      const retitle = () => (f.title = `${i + 1}. ${m.source} -> ${m.target}`);
      f.addBinding(m, 'source', { options: asOptions(MAPPING_SOURCES) }).on('change', () => (retitle(), this.changed()));
      f.addBinding(m, 'target', { options: targets }).on('change', () => (retitle(), this.changed()));
      for (const k of ['inMin', 'inMax', 'outMin', 'outMax'] as const) f.addBinding(m, k).on('change', () => this.changed());
      f.addBinding(m, 'curve', { options: asOptions(CURVE_TYPES) }).on('change', () => this.changed());
      f.addBinding(m, 'mode', { options: asOptions(MAPPING_MODES) }).on('change', () => this.changed());
      if (m.amount === undefined) m.amount = 1;
      f.addBinding(m, 'amount', { min: 0, max: 1 }).on('change', () => this.changed());
      const meter = this.meters[i]!;
      f.addBinding(meter, 'input', { readonly: true, view: 'graph', min: 0, max: 1, interval: 50, label: 'in' });
      f.addBinding(meter, 'output', { readonly: true, interval: 50, label: 'out' });
      f.addButton({ title: 'Remove' }).on('click', () => {
        mappings.splice(i, 1);
        this.changed(true);
      });
    });
  }

  /** Latest meter readings, one per mapping. */
  meterValues(): readonly Readonly<Meter>[] {
    return this.meters;
  }

  updateMeters(inputs: MappingInputs): void {
    this.store.preset.mappings.forEach((m, i) => {
      const meter = this.meters[i];
      if (!meter) return;
      const e = evaluateMapping(m, inputs);
      meter.input = e.input;
      meter.output = e.output;
    });
  }

  private changed(structural = false): void {
    if (structural) this.rebuild();
    this.store.emit('mappings');
  }
}
