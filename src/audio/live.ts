/**
 * Live analyzer wiring (browser). Connect any AudioNode (mic, line-in, media
 * element) to `analyzer.input`; `analyzer.source` is a LiveFeatureSource that
 * returns the latest causal FeatureFrame. Uses an AudioWorklet; falls back to a
 * ScriptProcessorNode running the same pipeline on the main thread.
 */
import type { FrameClock } from '../core/clock';
import { ZERO_FEATURES } from '../core/features';
import type { FeatureFrame, FeatureSource } from '../core/features';
import { RAW_HIGH, RAW_LOUDNESS, RAW_LOW, RAW_MID, RAW_ONSET } from './dsp';
import { LIVE_HOP_RATE, LiveFeaturePipeline } from './pipeline';
import workletUrl from './liveWorklet.ts?worker&url';

const LIVE_PROCESSOR_NAME = 'pp-live-features';

/** Latest-value FeatureSource. The clock is ignored (live = most recent causal analysis). */
export class LiveFeatureSource implements FeatureSource {
  private latest: FeatureFrame = ZERO_FEATURES;
  private hops = 0;

  at(_clock?: FrameClock): FeatureFrame {
    return this.latest;
  }

  /** Number of analysis hops received. */
  get hopCount(): number {
    return this.hops;
  }

  update(v: ArrayLike<number>): void {
    this.hops++;
    this.latest = { low: v[RAW_LOW]!, mid: v[RAW_MID]!, high: v[RAW_HIGH]!, onset: v[RAW_ONSET]!, loudness: v[RAW_LOUDNESS]! };
  }
}

export interface LiveAnalyzerOptions {
  readonly hopRate?: number;
  readonly autoGainWindowSec?: number;
  /** Skip the worklet (testing the fallback). */
  readonly forceScriptProcessor?: boolean;
}

export class LiveAudioAnalyzer {
  readonly source = new LiveFeatureSource();

  private constructor(
    readonly input: AudioNode,
    readonly mode: 'worklet' | 'script-processor',
    private readonly teardown: () => void,
  ) {}

  static async create(ctx: BaseAudioContext, opts: LiveAnalyzerOptions = {}): Promise<LiveAudioAnalyzer> {
    const hopRate = opts.hopRate ?? LIVE_HOP_RATE;
    if (!opts.forceScriptProcessor && ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule(workletUrl);
        const node = new AudioWorkletNode(ctx, LIVE_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: { hopRate, autoGainWindowSec: opts.autoGainWindowSec },
        });
        // Silent output to the destination keeps the node pulled by the graph.
        node.connect(ctx.destination);
        let a: LiveAudioAnalyzer | undefined = undefined;
        node.port.onmessage = (e: MessageEvent<{ values: Float32Array }>) => a?.source.update(e.data.values);
        a = new LiveAudioAnalyzer(node, 'worklet', () => {
          node.port.onmessage = null;
          node.disconnect();
        });
        return a;
      } catch (err) {
        console.warn('AudioWorklet unavailable, using ScriptProcessor fallback', err);
      }
    }
    const pipeline = new LiveFeaturePipeline(ctx.sampleRate, hopRate, opts.autoGainWindowSec);
    const node = ctx.createScriptProcessor(1024, 2, 1);
    const mono = new Float32Array(1024);
    let a: LiveAudioAnalyzer | undefined = undefined;
    node.onaudioprocess = (e) => {
      const ib = e.inputBuffer;
      const g = 1 / ib.numberOfChannels;
      mono.fill(0);
      for (let c = 0; c < ib.numberOfChannels; c++) {
        const d = ib.getChannelData(c);
        for (let i = 0; i < d.length; i++) mono[i] = mono[i]! + d[i]! * g;
      }
      pipeline.process(mono.subarray(0, ib.length), () => a?.source.update(pipeline.values));
    };
    node.connect(ctx.destination);
    a = new LiveAudioAnalyzer(node, 'script-processor', () => {
      node.onaudioprocess = null;
      node.disconnect();
    });
    return a;
  }

  dispose(): void {
    this.teardown();
  }
}
