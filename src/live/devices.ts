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

/** getUserMedia failed because the requested device id no longer exists (re-enumerated or unplugged). */
export function isDeviceMissing(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  return name === 'OverconstrainedError' || name === 'NotFoundError';
}

/**
 * Open a device by id, falling back when the id is gone: first to a device
 * with the same label (webcams and interfaces often re-enumerate with a new
 * id after a replug), then to the default device (`open(null)`).
 */
export async function openWithFallback<T>(
  kind: 'videoinput' | 'audioinput',
  want: { id: string | null; label: string | null },
  open: (deviceId: string | null) => Promise<T>,
): Promise<T> {
  if (!want.id) return open(null);
  try {
    return await open(want.id);
  } catch (e) {
    if (!isDeviceMissing(e)) throw e;
  }
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === kind && d.deviceId);
  const same = want.label ? all.find((d) => d.label === want.label && d.deviceId !== want.id) : undefined;
  return open(same ? same.deviceId : null);
}

export interface MidiPortInfo {
  readonly id: string;
  readonly name?: string | null;
  readonly type: string;
  readonly state: string;
}

/**
 * What a Web MIDI statechange means for the clock input: detach when the
 * attached input disconnects, re-attach when the wanted input (same id, or
 * same name: ports can come back with a new id) connects while none is attached.
 */
export function midiPortChange(
  port: MidiPortInfo | null | undefined,
  attachedId: string | null,
  wanted: { id: string | null; name: string | null },
): 'detach' | 'attach' | null {
  if (!port || port.type !== 'input') return null;
  if (port.state === 'disconnected') return port.id === attachedId ? 'detach' : null;
  if (port.state === 'connected' && attachedId === null) {
    if ((wanted.id && port.id === wanted.id) || (wanted.name && port.name === wanted.name)) return 'attach';
  }
  return null;
}
