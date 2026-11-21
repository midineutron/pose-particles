/**
 * App shell: mode switcher (offline / live / preview) with one panel per
 * mode (filled by src/app), the Tweakpane control pane, and a fullscreen toggle for the
 * output stage. The output stage and the controls are separate elements so
 * live projection can show the canvas alone (fullscreen the stage, or hide
 * the controls with H).
 *
 * Expected DOM (index.html): #stage (holds the output canvas), #controls,
 * #modes button[data-mode], #mode-panels section[data-mode], #fullscreen.
 */
import { Pane } from 'tweakpane';
import type { ParamRegistry, Preset, ResolvedParams } from '../core';
import { BUILTIN_PRESETS, PresetLibrary, emptyPreset, resolveParams, type KeyValueStore, type MappingInputs } from '../mapping';
import { MappingEditor } from './mappingEditor';
import { addMusicalPanel } from './musicalPanel';
import { ParamsPanel } from './paramsPanel';
import { PresetPanel } from './presetPanel';
import { UiStore } from './store';

export type AppMode = 'offline' | 'live' | 'preview';
export const APP_MODES: readonly AppMode[] = ['offline', 'live', 'preview'];

export interface AppShellOptions {
  readonly registry: ParamRegistry;
  /** Preset library storage; defaults to localStorage. */
  readonly storage?: KeyValueStore;
  readonly initialPreset?: Preset;
  readonly initialMode?: AppMode;
  readonly doc?: Document;
}

export class AppShell {
  readonly store: UiStore;
  readonly pane: Pane;
  readonly library: PresetLibrary;
  readonly mappingEditor: MappingEditor;
  readonly paramsPanel: ParamsPanel;
  readonly presetPanel: PresetPanel;
  private modeValue: AppMode;
  private modesLocked = false;
  private readonly modeListeners = new Set<(m: AppMode) => void>();
  private readonly doc: Document;

  constructor(private readonly opts: AppShellOptions) {
    this.doc = opts.doc ?? document;
    this.store = new UiStore(opts.initialPreset ?? BUILTIN_PRESETS[0] ?? emptyPreset());
    this.library = new PresetLibrary(opts.storage ?? localStorage);

    this.pane = new Pane({ container: this.el('#controls'), title: 'pose-particles' });
    const tabs = this.pane.addTab({ pages: [{ title: 'Params' }, { title: 'Mappings' }, { title: 'Presets' }] });
    const [paramsPage, mappingsPage, presetsPage] = tabs.pages;
    this.paramsPanel = new ParamsPanel(paramsPage!, opts.registry, this.store);
    this.mappingEditor = new MappingEditor(mappingsPage!, opts.registry, this.store);
    this.presetPanel = new PresetPanel(presetsPage!, this.store, this.library, () => {
      this.paramsPanel.rebuild();
      this.mappingEditor.rebuild();
    });
    addMusicalPanel(paramsPage!, this.store);

    this.modeValue = opts.initialMode ?? 'preview';
    for (const b of this.doc.querySelectorAll<HTMLButtonElement>('#modes button[data-mode]')) {
      b.addEventListener('click', () => this.setMode(b.dataset.mode as AppMode));
    }
    this.el('#fullscreen').addEventListener('click', () => void this.toggleFullscreen());
    this.doc.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'f') void this.toggleFullscreen();
      if (e.key === 'h') this.setControlsVisible(this.el('#controls').hidden);
    });
    this.setMode(this.modeValue);
  }

  private el<T extends HTMLElement = HTMLElement>(sel: string): T {
    const e = this.doc.querySelector<T>(sel);
    if (!e) throw new Error(`app shell: missing ${sel}`);
    return e;
  }

  get mode(): AppMode {
    return this.modeValue;
  }

  /** Refused (returns false) while modes are locked, unless it is the current mode. */
  setMode(mode: AppMode): boolean {
    if (this.modesLocked && mode !== this.modeValue) return false;
    this.modeValue = mode;
    for (const b of this.doc.querySelectorAll<HTMLButtonElement>('#modes button[data-mode]')) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    }
    for (const s of this.doc.querySelectorAll<HTMLElement>('#mode-panels [data-mode]')) s.hidden = s.dataset.mode !== mode;
    for (const fn of this.modeListeners) fn(mode);
    return true;
  }

  /** Disable mode switching (e.g. while an offline render owns the GPU). */
  setModesLocked(locked: boolean): void {
    this.modesLocked = locked;
    for (const b of this.doc.querySelectorAll<HTMLButtonElement>('#modes button[data-mode]')) b.disabled = locked;
  }

  get modesAreLocked(): boolean {
    return this.modesLocked;
  }

  onModeChange(fn: (m: AppMode) => void): () => void {
    this.modeListeners.add(fn);
    return () => this.modeListeners.delete(fn);
  }

  /** Panel element for a mode (index.html; wired by src/app/app.ts). */
  modePanel(mode: AppMode): HTMLElement {
    return this.el(`#mode-panels [data-mode="${mode}"]`);
  }

  /** Resolve the working preset for one frame. */
  resolve(inputs: MappingInputs): ResolvedParams {
    const p = this.store.preset;
    return resolveParams(this.opts.registry, { params: p.params, mappings: p.mappings, ...inputs });
  }

  /** Call once per displayed frame to drive the mapping meters. */
  updateMeters(inputs: MappingInputs): void {
    this.mappingEditor.updateMeters(inputs);
  }

  setControlsVisible(visible: boolean): void {
    this.el('#controls').hidden = !visible;
    this.el('#modes').hidden = !visible;
    this.el('#mode-panels').hidden = !visible;
  }

  async toggleFullscreen(): Promise<void> {
    if (this.doc.fullscreenElement) await this.doc.exitFullscreen();
    else await this.el('#stage').requestFullscreen();
  }
}
