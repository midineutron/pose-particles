/** Preset JSON file download / upload (browser only). */
import type { Preset, ValidationResult } from '../core';
import { parsePreset, serializePreset } from '../mapping';

export function presetFileName(p: Preset): string {
  const base = p.name.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'preset';
  return `${base}.preset.json`;
}

export function downloadPreset(p: Preset): void {
  const url = URL.createObjectURL(new Blob([serializePreset(p)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = presetFileName(p);
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export async function readPresetFile(file: File): Promise<ValidationResult> {
  return parsePreset(await file.text());
}

/** Open a file picker and parse the chosen preset. Resolves null if cancelled. */
export function pickPresetFile(): Promise<ValidationResult | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      resolve(f ? readPresetFile(f) : null);
    });
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}
