/**
 * Live audio: an AudioContext feeding LiveAudioAnalyzer (AudioWorklet) from a
 * getUserMedia input or a test oscillator. `features` is the analyzer's
 * latest-value FeatureSource.
 */
import { ZERO_FEATURES, type FeatureSource } from '../core';
import { LiveAudioAnalyzer } from '../audio';

export class LiveAudioInput {
  ctx: AudioContext | null = null;
  analyzer: LiveAudioAnalyzer | null = null;
  label = 'off';
  private stream: MediaStream | null = null;
  private node: AudioNode | null = null;
  private osc: { stop(): void } | null = null;

  readonly features: FeatureSource = {
    at: (c) => this.analyzer?.source.at(c) ?? ZERO_FEATURES,
  };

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
    this.osc?.stop();
    this.osc = null;
    this.node?.disconnect();
    this.node = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
  }

  /** Analyze an input device (null = default). Processing is disabled so the music is not "cleaned up". */
  async startDevice(deviceId: string | null): Promise<string | null> {
    const { ctx, analyzer } = await this.ensure();
    this.disconnectSource();
    const audio: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    const track = this.stream.getAudioTracks()[0]!;
    this.node = ctx.createMediaStreamSource(this.stream);
    this.node.connect(analyzer.input);
    this.label = track.label || 'audio input';
    return track.getSettings().deviceId ?? deviceId;
  }

  /** Test / demo source: a pulsing oscillator (not routed to the speakers). */
  async startOscillator(freq = 110, pulseHz = 2): Promise<void> {
    const { ctx, analyzer } = await this.ensure();
    this.disconnectSource();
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
