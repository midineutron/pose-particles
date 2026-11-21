/**
 * Live audio: an AudioContext feeding LiveAudioAnalyzer (AudioWorklet) from a
 * getUserMedia input or a test oscillator. `features` is the analyzer's
 * latest-value FeatureSource.
 *
 * Device loss: when the input track ends (interface unplugged, permission
 * revoked) `lost` is set and the input is reopened every second (same id, then
 * same label, then the default input) until it succeeds or another source is
 * started. Features decay to the analyzer's silence meanwhile.
 */
import { ZERO_FEATURES, type FeatureSource } from '../core';
import { LiveAudioAnalyzer } from '../audio';
import { openWithFallback } from './devices';

export class LiveAudioInput {
  ctx: AudioContext | null = null;
  analyzer: LiveAudioAnalyzer | null = null;
  label = 'off';
  /** The input device track ended and a reconnect is pending. */
  lost = false;
  reconnects = 0;
  private device: { id: string | null; label: string | null } | null = null;
  private retry = 0;
  private stream: MediaStream | null = null;
  private node: AudioNode | null = null;
  private osc: { stop(): void } | null = null;

  readonly features: FeatureSource = {
    at: (c) => this.analyzer?.source.at(c) ?? ZERO_FEATURES,
  };

  /** Called when the device is lost or reconnected. */
  onChange: () => void = () => {};

  get mode(): string {
    return this.analyzer?.mode ?? 'off';
  }

  private async ensure(): Promise<{ ctx: AudioContext; analyzer: LiveAudioAnalyzer }> {
    if (!this.ctx) this.ctx = new AudioContext({ latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    if (!this.analyzer) this.analyzer = await LiveAudioAnalyzer.create(this.ctx);
    return { ctx: this.ctx, analyzer: this.analyzer };
  }

  private disconnectSource(): void {
    clearTimeout(this.retry);
    this.retry = 0;
    this.osc?.stop();
    this.osc = null;
    this.node?.disconnect();
    this.node = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
  }

  /** Analyze an input device (null = default). Processing is disabled so the music is not "cleaned up". */
  async startDevice(deviceId: string | null): Promise<string | null> {
    const label = deviceId === this.device?.id ? this.device.label : null;
    return (await this.openDevice({ id: deviceId, label })) ?? null;
  }

  /** Actual device id, or undefined when another source superseded this open. */
  private async openDevice(want: { id: string | null; label: string | null }): Promise<string | null | undefined> {
    const { ctx, analyzer } = await this.ensure();
    this.disconnectSource();
    this.device = want;
    const stream = await openWithFallback('audioinput', want, (id) =>
      navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, ...(id ? { deviceId: { exact: id } } : {}) },
        video: false,
      }),
    );
    if (this.device !== want) {
      // Another source was started (or stop()) while this one was opening.
      for (const t of stream.getTracks()) t.stop();
      return undefined;
    }
    this.stream = stream;
    const track = stream.getAudioTracks()[0]!;
    this.node = ctx.createMediaStreamSource(stream);
    this.node.connect(analyzer.input);
    this.label = track.label || 'audio input';
    const id = track.getSettings().deviceId ?? want.id;
    this.device = { id, label: track.label || want.label };
    track.addEventListener('ended', () => {
      if (this.stream === stream) this.deviceLost();
    });
    return id;
  }

  private deviceLost(): void {
    const want = this.device;
    this.disconnectSource();
    this.device = want;
    this.lost = true;
    this.label = `lost: ${want?.label ?? 'audio input'}`;
    this.onChange();
    const attempt = async () => {
      this.retry = 0;
      if (this.device !== want || !want) return;
      try {
        if ((await this.openDevice(want)) === undefined) return;
        this.lost = false;
        this.reconnects++;
        this.onChange();
      } catch {
        if (this.device === want) this.retry = window.setTimeout(() => void attempt(), 1000);
      }
    };
    this.retry = window.setTimeout(() => void attempt(), 1000);
  }

  /** Test / demo source: a pulsing oscillator (not routed to the speakers). */
  async startOscillator(freq = 110, pulseHz = 2): Promise<void> {
    const { ctx, analyzer } = await this.ensure();
    this.disconnectSource();
    this.device = null;
    this.lost = false;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.value = 0.3;
    const lfo = ctx.createOscillator();
    lfo.type = 'square';
    lfo.frequency.value = pulseHz;
    const depth = ctx.createGain();
    depth.gain.value = 0.25;
    lfo.connect(depth).connect(gain.gain);
    osc.connect(gain).connect(analyzer.input);
    osc.start();
    lfo.start();
    this.node = gain;
    this.osc = { stop: () => (osc.stop(), lfo.stop()) };
    this.label = `oscillator ${freq} Hz`;
  }

  stop(): void {
    this.disconnectSource();
    this.device = null;
    this.lost = false;
    this.label = 'off';
  }

  dispose(): void {
    this.stop();
    this.analyzer?.dispose();
    this.analyzer = null;
    void this.ctx?.close();
    this.ctx = null;
  }
}
