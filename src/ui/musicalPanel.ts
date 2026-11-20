/** Offline musical-time fields: manual BPM, downbeat offset (ms), beats per bar. */
import type { ContainerApi } from '@tweakpane/core';
import type { FolderApi } from 'tweakpane';
import type { UiStore } from './store';

export function addMusicalPanel(root: ContainerApi, store: UiStore): FolderApi {
  const f = root.addFolder({ title: 'Musical time (offline)', expanded: true });
  const m = store.musical;
  f.addBinding(m, 'bpm', { label: 'BPM', min: 20, max: 300, step: 0.01 }).on('change', () => store.emit('musical'));
  f.addBinding(m, 'downbeatOffsetMs', { label: 'downbeat ms', min: -10_000, max: 600_000, step: 1 }).on('change', () => store.emit('musical'));
  f.addBinding(m, 'beatsPerBar', { label: 'beats / bar', min: 1, max: 16, step: 1 }).on('change', () => store.emit('musical'));
  return f;
}
