/**
 * Preset library panel: built-in starters + localStorage library, name/seed,
 * save, delete, JSON download/upload.
 */
import type { ContainerApi } from '@tweakpane/core';
import type { FolderApi, ListBladeApi } from 'tweakpane';
import type { Preset, ValidationResult } from '../core';
import { BUILTIN_PRESETS, PresetLibrary } from '../mapping';
import { downloadPreset, pickPresetFile } from './presetFiles';
import type { UiStore } from './store';

const BUILTIN_PREFIX = 'builtin:';
const STORED_PREFIX = 'stored:';

export class PresetPanel {
  private folder: FolderApi;
  private selection = { value: '' };
  readonly status = { message: '' };

  constructor(
    private readonly root: ContainerApi,
    private readonly store: UiStore,
    private readonly library: PresetLibrary,
    /** Called after a preset is loaded into the store so other panels can rebuild. */
    private readonly onLoaded: () => void,
  ) {
    this.folder = this.root.addFolder({ title: 'Presets', expanded: true });
    this.rebuild();
  }

  private choices(): { text: string; value: string }[] {
    return [
      ...BUILTIN_PRESETS.map((p) => ({ text: p.name, value: BUILTIN_PREFIX + p.name })),
      ...this.library.names().map((n) => ({ text: n, value: STORED_PREFIX + n })),
    ];
  }

  rebuild(): void {
    this.folder.dispose();
    this.folder = this.root.addFolder({ title: 'Presets', expanded: true });
    const f = this.folder;
    const choices = this.choices();
    if (!choices.some((c) => c.value === this.selection.value)) this.selection.value = choices[0]?.value ?? '';
    const list = f.addBlade({ view: 'list', label: 'library', options: choices, value: this.selection.value }) as ListBladeApi<string>;
    list.on('change', (ev) => (this.selection.value = ev.value));
    f.addButton({ title: 'Load selected' }).on('click', () => this.loadSelected());
    f.addButton({ title: 'Delete selected' }).on('click', () => {
      if (!this.selection.value.startsWith(STORED_PREFIX)) return this.report('built-in presets cannot be deleted');
      this.library.remove(this.selection.value.slice(STORED_PREFIX.length));
      this.rebuild();
    });
    f.addBlade({ view: 'separator' });
    f.addBinding(this.store.preset, 'name').on('change', () => this.store.emit('preset'));
    f.addBinding(this.store.preset, 'seed', { step: 1 }).on('change', (ev) => {
      this.store.preset.seed = Math.max(0, Math.round(ev.value));
      this.store.emit('preset');
    });
    f.addButton({ title: 'Save to library' }).on('click', () => {
      const p = this.store.snapshot();
      this.library.save(p);
      this.selection.value = STORED_PREFIX + p.name;
      this.report(`saved ${p.name}`);
      this.rebuild();
    });
    f.addButton({ title: 'Download JSON' }).on('click', () => downloadPreset(this.store.snapshot()));
    f.addButton({ title: 'Upload JSON' }).on('click', () => {
      void pickPresetFile().then((r) => r && this.apply(r));
    });
    f.addBinding(this.status, 'message', { readonly: true, label: 'status', interval: 200 });
  }

  private loadSelected(): void {
    const v = this.selection.value;
    if (v.startsWith(BUILTIN_PREFIX)) {
      const p = BUILTIN_PRESETS.find((b) => b.name === v.slice(BUILTIN_PREFIX.length));
      if (p) this.apply({ ok: true, preset: p });
    } else if (v.startsWith(STORED_PREFIX)) this.apply(this.library.load(v.slice(STORED_PREFIX.length)));
  }

  /** Load a validated preset (or report errors). */
  apply(r: ValidationResult): void {
    if (!r.ok) return this.report(`invalid preset: ${r.errors.join('; ')}`);
    this.load(r.preset);
  }

  load(p: Preset): void {
    this.store.load(p);
    this.report(`loaded ${p.name}`);
    this.rebuild();
    this.onLoaded();
  }

  private report(message: string): void {
    this.status.message = message;
  }
}
