import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/audio', () => ({
  LiveAudioAnalyzer: { create: async () => ({ mode: 'worklet', input: {}, source: { at: () => null }, dispose() {} }) },
}));

import { LiveAudioInput } from '../../src/live/audioInput';
import { CameraInput } from '../../src/live/camera';
import { midiPortChange, openWithFallback } from '../../src/live/devices';

/** Fake getUserMedia world: a set of devices, each with an id and a label. */
class FakeDevices {
  devices: { kind: 'videoinput' | 'audioinput'; deviceId: string; label: string }[] = [];
  opened: (string | null)[] = [];
  tracks: FakeTrack[] = [];
  readonly mediaDevices = {
    enumerateDevices: async () => this.devices.map((d) => ({ ...d, groupId: '' })),
    getUserMedia: async (c: { video?: false | { deviceId?: { exact: string } }; audio?: false | { deviceId?: { exact: string } } }) => {
      const kind = c.video ? 'videoinput' : 'audioinput';
      const want = (c.video || c.audio || {}).deviceId?.exact ?? null;
      this.opened.push(want);
      const all = this.devices.filter((d) => d.kind === kind);
      const d = want ? all.find((x) => x.deviceId === want) : all[0];
      if (!d) throw Object.assign(new Error('gone'), { name: want ? 'OverconstrainedError' : 'NotFoundError' });
      const t = new FakeTrack(d.deviceId, d.label);
      this.tracks.push(t);
      return { getVideoTracks: () => [t], getAudioTracks: () => [t], getTracks: () => [t] };
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

class FakeTrack extends EventTarget {
  readyState = 'live';
  muted = false;
  constructor(readonly id: string, readonly label: string) {
    super();
  }
  getSettings() {
    return { deviceId: this.id };
  }
  stop() {
    this.readyState = 'ended';
  }
  unplug() {
    this.stop();
    this.dispatchEvent(new Event('ended'));
  }
}

function install(): FakeDevices {
  const f = new FakeDevices();
  vi.stubGlobal('navigator', { mediaDevices: f.mediaDevices });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', { createElement: () => ({ play: async () => {}, srcObject: null }) });
  return f;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('openWithFallback', () => {
  it('uses the id, then the same label under a new id, then the default device', async () => {
    const f = install();
    f.devices = [
      { kind: 'videoinput', deviceId: 'b', label: 'Built-in' },
      { kind: 'videoinput', deviceId: 'new', label: 'USB Cam' },
    ];
    const open = (id: string | null) => f.mediaDevices.getUserMedia({ video: id ? { deviceId: { exact: id } } : {}, audio: false });
    const byId = await openWithFallback('videoinput', { id: 'b', label: null }, open);
    expect(byId.getVideoTracks()[0]!.id).toBe('b');
    const byLabel = await openWithFallback('videoinput', { id: 'old', label: 'USB Cam' }, open);
    expect(byLabel.getVideoTracks()[0]!.id).toBe('new');
    const byDefault = await openWithFallback('videoinput', { id: 'old', label: 'Other' }, open);
    expect(byDefault.getVideoTracks()[0]!.id).toBe('b');
    expect(f.opened).toEqual(['b', 'old', 'new', 'old', null]);
  });

  it('does not mask other errors (permission denied)', async () => {
    install();
    const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    const open = vi.fn(async () => Promise.reject(denied));
    await expect(openWithFallback('audioinput', { id: 'x', label: 'X' }, open)).rejects.toBe(denied);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('CameraInput reconnect', () => {
  it('finds a webcam that re-enumerated with a new id by its label', async () => {
    const f = install();
    f.devices = [
      { kind: 'videoinput', deviceId: 'b', label: 'Built-in' },
      { kind: 'videoinput', deviceId: 'usb-1', label: 'USB Cam' },
    ];
    const cam = new CameraInput();
    await cam.start('usb-1');
    expect(cam.status).toBe('ok');
    f.devices[1] = { kind: 'videoinput', deviceId: 'usb-2', label: 'USB Cam' };
    f.tracks.at(-1)!.unplug();
    await vi.waitFor(() => expect(cam.status).toBe('ok'));
    expect(cam.activeDeviceId).toBe('usb-2');
    expect(cam.reconnects).toBe(1);
    cam.stop();
  });

  it('falls back to the default camera when nothing matches', async () => {
    const f = install();
    f.devices = [{ kind: 'videoinput', deviceId: 'b', label: 'Built-in' }];
    const cam = new CameraInput();
    await cam.start('gone');
    expect(cam.status).toBe('ok');
    expect(cam.activeDeviceId).toBe('b');
    cam.stop();
  });
});

describe('LiveAudioInput device loss', () => {
  it('reopens the input when its track ends (same label, new id)', async () => {
    const f = install();
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running';
        createMediaStreamSource() {
          return { connect() {}, disconnect() {} };
        }
      },
    );
    f.devices = [{ kind: 'audioinput', deviceId: 'if-1', label: 'Interface' }];
    const a = new LiveAudioInput();
    const changes: boolean[] = [];
    a.onChange = () => changes.push(a.lost);
    expect(await a.startDevice('if-1')).toBe('if-1');
    f.devices = [];
    f.tracks.at(-1)!.unplug();
    expect(a.lost).toBe(true);
    await new Promise((r) => setTimeout(r, 1100)); // first retry: still unplugged
    expect(a.lost).toBe(true);
    f.devices = [{ kind: 'audioinput', deviceId: 'if-2', label: 'Interface' }];
    await vi.waitFor(() => expect(a.lost).toBe(false), { timeout: 3000 });
    expect(a.reconnects).toBe(1);
    expect(a.label).toBe('Interface');
    expect(changes).toEqual([true, false]);
    a.stop();
  });
});

describe('midiPortChange', () => {
  const port = (id: string, state: string, name = 'Clock') => ({ id, name, type: 'input', state });
  it('detaches the attached input on disconnect', () => {
    expect(midiPortChange(port('m1', 'disconnected'), 'm1', { id: 'm1', name: 'Clock' })).toBe('detach');
    expect(midiPortChange(port('m2', 'disconnected'), 'm1', { id: 'm1', name: 'Clock' })).toBeNull();
  });
  it('reattaches the wanted input (by id or name) only while none is attached', () => {
    expect(midiPortChange(port('m1', 'connected'), null, { id: 'm1', name: 'Clock' })).toBe('attach');
    expect(midiPortChange(port('m9', 'connected'), null, { id: 'm1', name: 'Clock' })).toBe('attach');
    expect(midiPortChange(port('m9', 'connected', 'Other'), null, { id: 'm1', name: 'Clock' })).toBeNull();
    expect(midiPortChange(port('m1', 'connected'), 'm1', { id: 'm1', name: 'Clock' })).toBeNull();
    expect(midiPortChange({ id: 'o1', type: 'output', state: 'connected' }, null, { id: 'o1', name: null })).toBeNull();
  });
});
