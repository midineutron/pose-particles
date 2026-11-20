/** Device choices (camera, audio input, MIDI input) persisted in localStorage. */

export interface DeviceChoices {
  camera: string | null;
  audio: string | null;
  midi: string | null;
}

export const DEVICES_KEY = 'pose-particles.live.devices.v1';

export interface KeyValue {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

export function loadDeviceChoices(store: KeyValue = localStorage): DeviceChoices {
  try {
    const v = JSON.parse(store.getItem(DEVICES_KEY) ?? '{}') as Partial<DeviceChoices>;
    const s = (x: unknown) => (typeof x === 'string' && x ? x : null);
    return { camera: s(v.camera), audio: s(v.audio), midi: s(v.midi) };
  } catch {
    return { camera: null, audio: null, midi: null };
  }
}

export function saveDeviceChoices(c: DeviceChoices, store: KeyValue = localStorage): void {
  store.setItem(DEVICES_KEY, JSON.stringify(c));
}

export interface DeviceOption {
  readonly id: string;
  readonly label: string;
}

/** Media devices of one kind. Labels are empty until the user granted access once. */
export async function listMediaDevices(kind: 'videoinput' | 'audioinput'): Promise<DeviceOption[]> {
  const all = await navigator.mediaDevices.enumerateDevices();
  return all
    .filter((d) => d.kind === kind && d.deviceId)
    .map((d, i) => ({ id: d.deviceId, label: d.label || `${kind === 'videoinput' ? 'Camera' : 'Input'} ${i + 1}` }));
}

/** Pick the stored id when it is still present, else the first option, else null. */
export function pickDevice(options: readonly DeviceOption[], stored: string | null): string | null {
  if (stored && options.some((o) => o.id === stored)) return stored;
  return options[0]?.id ?? null;
}

/** Per-mode particle counts (not part of presets). */
export type CountMode = 'offline' | 'live' | 'preview';
export const DEFAULT_COUNTS: Readonly<Record<CountMode, number>> = { offline: 1_000_000, live: 100_000, preview: 100_000 };
export const COUNTS_KEY = 'pose-particles.counts.v1';
export const MAX_COUNT = 4_000_000;

export function loadCount(mode: CountMode, store: KeyValue = localStorage): number {
  try {
    const v = (JSON.parse(store.getItem(COUNTS_KEY) ?? '{}') as Record<string, unknown>)[mode];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1000 && v <= MAX_COUNT) return v;
  } catch {
    /* fall through */
  }
  return DEFAULT_COUNTS[mode];
}

export function saveCount(mode: CountMode, count: number, store: KeyValue = localStorage): void {
  let all: Record<string, unknown> = {};
  try {
    all = JSON.parse(store.getItem(COUNTS_KEY) ?? '{}') as Record<string, unknown>;
  } catch {
    /* reset */
  }
  all[mode] = Math.round(Math.min(MAX_COUNT, Math.max(1000, count)));
  store.setItem(COUNTS_KEY, JSON.stringify(all));
}
