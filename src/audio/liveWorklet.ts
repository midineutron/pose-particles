/**
 * AudioWorkletProcessor running LiveFeaturePipeline on the audio thread.
 * Posts { hop, values } (values = Float32Array of 5) once per hop.
 * processorOptions: { hopRate?: number, autoGainWindowSec?: number }.
 */
import { LiveFeaturePipeline } from './pipeline';

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, ctor: new (options: { processorOptions?: unknown }) => AudioWorkletProcessor): void;

export const LIVE_PROCESSOR_NAME = 'pp-live-features';

class LiveFeatureProcessor extends AudioWorkletProcessor {
  private readonly pipeline: LiveFeaturePipeline;
  private mono = new Float32Array(128);

  constructor(options: { processorOptions?: unknown }) {
    super(options);
    const o = (options.processorOptions ?? {}) as { hopRate?: number; autoGainWindowSec?: number };
    this.pipeline = new LiveFeaturePipeline(sampleRate, o.hopRate, o.autoGainWindowSec);
  }

  process(inputs: Float32Array[][]): boolean {
    const chans = inputs[0];
    if (!chans || chans.length === 0) return true;
    const len = chans[0]!.length;
    if (this.mono.length !== len) this.mono = new Float32Array(len);
    const g = 1 / chans.length;
    for (let i = 0; i < len; i++) {
      let s = 0;
      for (const c of chans) s += c[i]!;
      this.mono[i] = s * g;
    }
    this.pipeline.process(this.mono, (hop) => {
      this.port.postMessage({ hop, values: Float32Array.from(this.pipeline.values) });
    });
    return true;
  }
}

registerProcessor(LIVE_PROCESSOR_NAME, LiveFeatureProcessor);
