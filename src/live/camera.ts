/**
 * Camera via getUserMedia with loss recovery. When the track ends (unplugged,
 * revoked) the status becomes 'lost' and the camera is reopened on
 * devicechange and on a 1 s retry timer; when it is muted (frames stop) the
 * status is 'muted'. Consumers keep their last pose meanwhile (the video
 * element just stops producing new frames). A camera that comes back under a
 * new device id is found by label; failing that the default camera is used.
 */
import { openWithFallback } from './devices';

export type CameraStatus = 'off' | 'starting' | 'ok' | 'muted' | 'lost' | 'error';

export class CameraInput {
  readonly video: HTMLVideoElement;
  status: CameraStatus = 'off';
  detail = '';
  reconnects = 0;
  private stream: MediaStream | null = null;
  private deviceId: string | null = null;
  /** Label of the last opened track, for finding the camera again under a new id. */
  private label: string | null = null;
  private watchdog = 0;
  private reconnecting = false;
  private readonly onDeviceChange = () => {
    if (this.status === 'lost' || this.status === 'error') void this.reconnect();
  };

  constructor(
    private readonly onStatus: (s: CameraStatus, detail: string) => void = () => {},
    readonly constraints: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  ) {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.autoplay = true;
    this.video = v;
  }

  get track(): MediaStreamTrack | null {
    return this.stream?.getVideoTracks()[0] ?? null;
  }

  /** Actual device id of the open track (after an implicit default pick). */
  get activeDeviceId(): string | null {
    return this.track?.getSettings().deviceId ?? this.deviceId;
  }

  async start(deviceId: string | null): Promise<void> {
    this.stop();
    if (deviceId !== this.deviceId) this.label = null;
    this.deviceId = deviceId;
    navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChange);
    this.watchdog = window.setInterval(() => this.check(), 500);
    this.set('starting');
    await this.open();
  }

  stop(): void {
    clearInterval(this.watchdog);
    this.watchdog = 0;
    navigator.mediaDevices.removeEventListener('devicechange', this.onDeviceChange);
    this.releaseStream();
    this.set('off');
  }

  /** Test hook: end the track as if the device was unplugged. */
  simulateLoss(): void {
    const t = this.track;
    if (!t) return;
    t.stop();
    t.dispatchEvent(new Event('ended'));
  }

  private set(s: CameraStatus, detail = ''): void {
    if (s === this.status && detail === this.detail) return;
    this.status = s;
    this.detail = detail;
    this.onStatus(s, detail);
  }

  private releaseStream(): void {
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    this.video.srcObject = null;
  }

  private async open(): Promise<boolean> {
    try {
      const stream = await openWithFallback('videoinput', { id: this.deviceId, label: this.label }, (id) =>
        navigator.mediaDevices.getUserMedia({ video: { ...this.constraints, ...(id ? { deviceId: { exact: id } } : {}) }, audio: false }),
      );
      if (!this.watchdog) {
        for (const t of stream.getTracks()) t.stop();
        return false;
      }
      this.releaseStream();
      this.stream = stream;
      const track = stream.getVideoTracks()[0]!;
      this.deviceId = track.getSettings().deviceId ?? this.deviceId;
      this.label = track.label || this.label;
      track.addEventListener('ended', () => this.lost('track ended'));
      track.addEventListener('mute', () => this.status === 'ok' && this.set('muted', 'no frames'));
      track.addEventListener('unmute', () => this.status === 'muted' && this.set('ok'));
      this.video.srcObject = stream;
      await this.video.play().catch(() => {});
      this.set('ok', track.label);
      return true;
    } catch (e) {
      this.set(this.status === 'lost' ? 'lost' : 'error', String(e));
      return false;
    }
  }

  private lost(why: string): void {
    if (!this.watchdog || this.status === 'lost') return;
    this.set('lost', why);
    void this.reconnect();
  }

  private check(): void {
    const t = this.track;
    if (this.status === 'ok' || this.status === 'muted') {
      if (!t || t.readyState === 'ended') this.lost('track ended');
      else if (t.muted && this.status === 'ok') this.set('muted', 'no frames');
      else if (!t.muted && this.status === 'muted') this.set('ok');
    } else if (this.status === 'lost' || this.status === 'error') {
      void this.reconnect();
    }
  }

  private async reconnect(): Promise<void> {
    if (this.reconnecting || !this.watchdog) return;
    this.reconnecting = true;
    try {
      if (await this.open()) this.reconnects++;
    } finally {
      // Throttle: at most one attempt per second.
      setTimeout(() => (this.reconnecting = false), 1000);
    }
  }
}
