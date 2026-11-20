/**
 * Offline render through the real modules (used by the app UI and the
 * end-to-end tests):
 *
 *   song PCM -> audio pre-pass -> OfflineFeatureSource
 *   manual BPM + downbeat -> OfflineMusicalTimeSource
 *   video -> VideoFrameSource (VFR, offset, hold/loop)
 *        -> SmoothedPoseProvider(CachedPoseProvider(MediaPipePoseProvider, IndexedDB))
 *   preset + mappings -> resolveParams per frame
 *   -> PoseParticleSim at the output size -> Mp4EncoderSink (H.264 + AAC) -> target
 *
 * Pose runs once per distinct source frame (renderOffline tracks the source
 * frame serial); the cache is keyed by the raw source timestamp. Wall clock is
 * read only for progress and the optional profile, never by the sim.
 */
import type * as THREE from 'three/webgpu';
import {
  sha256Hex,
  type FrameClock,
  type FrameSink,
  type ParamRegistry,
  type PoseFrame,
  type PoseInputFrame,
  type PoseProvider,
  type PoseProviderOptions,
  type Preset,
} from '../core';
import { OfflineFeatureSource, analyzeOffline, downmix, type OfflineFeatureData } from '../audio';
import { createRenderer } from '../particles/createRenderer';
import { resolveParams } from '../mapping';
import {
  Mp4EncoderSink,
  VideoFrameSource,
  offsetMsToUs,
  renderOffline,
  type OutputPreset,
  type RenderProgress,
  type RenderResult,
  type RenderTarget,
  type SongPcm,
  type VideoEndMode,
} from '../offline';
import { PoseParticleSim } from '../particles';
import {
  CachedPoseProvider,
  MediaPipePoseProvider,
  SmoothedPoseProvider,
  smoothingFromParams,
  type MediaPipePoseConfig,
  type PoseCacheStore,
} from '../pose';
import { OfflineMusicalTimeSource } from '../time';
import type { MusicalSettings } from '../ui';

/** Uploaded media plus the per-fps audio pre-pass (computed once per fps). */
export class OfflineProject {
  private readonly features = new Map<number, OfflineFeatureData>();
  private mono: Float32Array | null = null;

  constructor(
    readonly song: SongPcm,
    readonly video: Blob | null,
    /** hashVideo(video): pose cache key. */
    readonly videoHash: string | null,
  ) {}

  /** Whole-song pre-pass at `fps` (cached). */
  featuresAt(fps: number): OfflineFeatureData {
    let d = this.features.get(fps);
    if (!d) {
      this.mono ??= downmix(this.song.channels);
      d = analyzeOffline(this.mono, this.song.sampleRate, fps);
      this.features.set(fps, d);
    }
    return d;
  }
}

export interface RenderProfile {
  readonly frames: number;
  /** Distinct source frames sent to the pose provider. */
  readonly poseFrames: number;
  readonly totalMs: number;
  /** PoseProvider.detect, including cache lookups and model inference. */
  readonly poseMs: number;
  /** Source video demux + decode (VideoFrameSource.frameAt). */
  readonly decodeMs: number;
  /** sim.step + sim.render CPU submit. */
  readonly simCpuMs: number;
  /** Waiting for the GPU to finish the frame (sim + post). */
  readonly simGpuMs: number;
  /** VideoFrame from the canvas (readback) + encode submit. */
  readonly captureMs: number;
  /** Encoder / muxer backpressure (encode throughput). */
  readonly encodeWaitMs: number;
}

export interface ProjectRenderOptions {
  readonly project: OfflineProject;
  readonly preset: Preset;
  readonly registry: ParamRegistry;
  readonly musical: MusicalSettings;
  readonly output: OutputPreset;
  readonly count: number;
  readonly endMode: VideoEndMode;
  /** A/V offset in ms; > 0 delays the video. */
  readonly offsetMs: number;
  readonly target: RenderTarget;
  readonly poseStore: PoseCacheStore;
  readonly poseConfig?: Partial<MediaPipePoseConfig>;
  /**
   * Replaces MediaPipe as the provider behind the cache + smoothing (tests:
   * long renders without hours of inference). `modelId` keys its cache entries.
   */
  readonly poseInner?: { readonly provider: PoseProvider; readonly modelId: string };
  /** Canvas to render into (sized to the output); a detached one is created if omitted. */
  readonly canvas?: HTMLCanvasElement;
  readonly signal?: AbortSignal;
  readonly onProgress?: (p: RenderProgress) => void;
  /** Called after each frame is stepped, before encode (tests: sync checks). */
  readonly onFrame?: (frameIndex: number, pose: PoseFrame, clock: FrameClock) => void;
  /** SHA-256 of every pre-encode frame (sim.readPixels), in result.hashes. Slow at 1080p. */
  readonly hashFrames?: boolean;
  /** Per-stage timing (adds a GPU sync per frame). */
  readonly profile?: boolean;
  /** Teeth check only: perturb features with Math.random, which must break determinism. */
  readonly probeRandom?: boolean;
}

export interface ProjectRenderResult extends RenderResult {
  readonly inferenceCalls: number;
  readonly cacheHits: number;
  readonly hashes: string[];
  readonly codec: string;
  readonly bytes: number;
  readonly profile: RenderProfile | null;
}

/** Wraps a provider to time detect(). */
class TimedPoseProvider implements PoseProvider {
  ms = 0;
  calls = 0;
  constructor(private readonly inner: PoseProvider) {}
  init(o: PoseProviderOptions): Promise<void> {
    return this.inner.init(o);
  }
  async detect(frame: PoseInputFrame, ts: number): Promise<PoseFrame> {
    const t0 = performance.now();
    try {
      return await this.inner.detect(frame, ts);
    } finally {
      this.ms += performance.now() - t0;
      this.calls++;
    }
  }
  dispose(): void {
    this.inner.dispose();
  }
}

export async function renderProject(o: ProjectRenderOptions): Promise<ProjectRenderResult> {
  const { project, output, registry, preset } = o;
  const { width, height, fps } = output;
  const canvas = o.canvas ?? document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const t0 = performance.now();

  const featureSource = new OfflineFeatureSource(project.featuresAt(fps));
  const features = o.probeRandom
    ? { at: (c: FrameClock) => ({ ...featureSource.at(c), low: featureSource.at(c).low + Math.random() * 1e-3 }) }
    : featureSource;
  const m = o.musical;
  const musical = new OfflineMusicalTimeSource(m.bpm, m.downbeatOffsetMs, m.beatsPerBar);
  const params = (clock: FrameClock) =>
    resolveParams(registry, { params: preset.params, mappings: preset.mappings, features: features.at(clock), musical: musical.at(clock) });

  let renderer: THREE.WebGPURenderer | null = null;
  let sim: PoseParticleSim | null = null;
  let source: VideoFrameSource | null = null;
  let cached: CachedPoseProvider | null = null;
  let timedPose: TimedPoseProvider | null = null;
  try {
    renderer = await createRenderer(canvas, width, height);
    const device = (renderer.backend as unknown as { device: GPUDevice }).device;
    sim = new PoseParticleSim();
    await sim.init({ renderer }, { count: o.count, width, height, seed: preset.seed });

    let video: VideoFrameSource | null = null;
    let decodeMs = 0;
    if (project.video) {
      source = await VideoFrameSource.open(project.video, o.endMode);
      const src = source;
      video = o.profile
        ? ({
            durationUs: src.durationUs,
            async frameAt(t: number) {
              const s = performance.now();
              try {
                return await src.frameAt(t);
              } finally {
                decodeMs += performance.now() - s;
              }
            },
          } as unknown as VideoFrameSource)
        : src;
      const inner = o.poseInner ?? (() => {
        const mp = new MediaPipePoseProvider(o.poseConfig);
        return { provider: mp, modelId: mp.modelId };
      })();
      cached = new CachedPoseProvider(inner.provider, o.poseStore, project.videoHash ?? 'unhashed', inner.modelId);
      const smoothing = smoothingFromParams({ ...registry.defaults(), ...preset.params });
      timedPose = new TimedPoseProvider(new SmoothedPoseProvider(cached, smoothing, fps));
      await timedPose.init({ maxPeople: 1, segmentation: true });
    }

    const mp4 = new Mp4EncoderSink({ target: o.target, audio: project.song });
    const hashes: string[] = [];
    let simGpuMs = 0;
    const s = sim;
    const sink: FrameSink = {
      begin: (i) => mp4.begin(i),
      async writeFrame(f) {
        if (o.profile) {
          const g = performance.now();
          await device.queue.onSubmittedWorkDone();
          simGpuMs += performance.now() - g;
        }
        // Capture into the encoder first (synchronously), then read back for hashing.
        const written = mp4.writeFrame(f);
        if (o.hashFrames) {
          const px = await s.readPixels();
          hashes.push(await sha256Hex(px.data));
        }
        await written;
      },
      end: () => mp4.end(),
      abort: (r) => mp4.abort(r),
    };

    let simCpuMs = 0;
    const timedSim = o.profile
      ? {
          step(i: Parameters<PoseParticleSim['step']>[0]) {
            const a = performance.now();
            s.step(i);
            simCpuMs += performance.now() - a;
          },
          render() {
            const a = performance.now();
            s.render();
            simCpuMs += performance.now() - a;
          },
        }
      : s;

    const r = await renderOffline({
      sim: timedSim as PoseParticleSim,
      canvas,
      fps,
      audio: project.song,
      video,
      avOffsetUs: offsetMsToUs(o.offsetMs),
      pose: timedPose,
      features,
      musical,
      params,
      sink,
      signal: o.signal,
      onProgress: o.onProgress,
      onFrame: o.onFrame ? (f, pose) => o.onFrame!(f, pose, { frameIndex: f, fps, timeSec: f / fps }) : undefined,
    });

    const profile: RenderProfile | null = o.profile
      ? {
          frames: r.frames,
          poseFrames: timedPose?.calls ?? 0,
          totalMs: performance.now() - t0,
          poseMs: timedPose?.ms ?? 0,
          decodeMs,
          simCpuMs,
          simGpuMs,
          captureMs: mp4.timing.captureMs,
          encodeWaitMs: mp4.timing.waitMs,
        }
      : null;
    return {
      ...r,
      inferenceCalls: cached?.counters.inferenceCalls ?? 0,
      cacheHits: cached?.counters.hits ?? 0,
      hashes,
      codec: mp4.videoCodec,
      bytes: o.target.bytesWritten(),
      profile,
    };
  } finally {
    timedPose?.dispose();
    await source?.dispose();
    sim?.dispose();
    renderer?.dispose();
  }
}
