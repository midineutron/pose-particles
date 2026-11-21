/**
 * Offline render through the real modules (used by the app UI and the
 * end-to-end tests):
 *
 *   song PCM -> audio pre-pass -> OfflineFeatureSource
 *   manual BPM + downbeat -> OfflineMusicalTimeSource
 *   video -> pose pre-pass: MediaPipePoseProvider over every source frame in order -> IndexedDB
 *   video -> VideoFrameSource (VFR, offset, hold/loop)
 *        -> SmoothedPoseProvider(CachedPoseProvider(read-only, IndexedDB))
 *   preset + mappings -> resolveParams per frame
 *   -> PoseParticleSim at the output size -> Mp4EncoderSink (H.264 + AAC) -> target
 *
 * Pose runs in a pre-pass before the render (runPosePrepass): one tracker pass
 * over the source frames from the first, so the cache, keyed by the raw source
 * timestamp, holds the same detections whatever was rendered before (cancelled
 * renders, other fps, other offsets). The render only reads the cache. Wall
 * clock is read only for progress and the optional profile, never by the sim.
 */
import type * as THREE from 'three/webgpu';
import {
  frameCountForSamples,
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
  sourceTimeUs,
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
  runPosePrepass,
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
  /** Render progress (output frames). Starts after the pose pre-pass. */
  readonly onProgress?: (p: RenderProgress) => void;
  /**
   * Pose pre-pass progress, in source frames (totalFrames is estimated from the
   * container index). Only called when the pre-pass runs, i.e. the cache does
   * not already hold a finished pass for this video + model; it always runs
   * before any onProgress call.
   */
  readonly onPoseProgress?: (p: RenderProgress) => void;
  /** Called after each frame is stepped, before encode (tests: sync checks). */
  readonly onFrame?: (frameIndex: number, pose: PoseFrame, clock: FrameClock) => void;
  /** SHA-256 of every captured frame (the VideoFrame handed to the encoder, as RGBA), in result.hashes. Slow at 1080p. */
  readonly hashFrames?: boolean;
  /** Per-stage timing (adds a GPU sync per frame). */
  readonly profile?: boolean;
  /** Teeth check only (dev builds; ignored in production): perturb features with Math.random, which must break determinism. */
  readonly probeRandom?: boolean;
}

export interface PosePrepassInfo {
  /** False when the cache already held a finished pre-pass for this video + model. */
  readonly ran: boolean;
  /** Source frames detected (= inference calls). */
  readonly frames: number;
  readonly elapsedSec: number;
}

export interface ProjectRenderResult extends RenderResult {
  /** Model inferences (all in the pre-pass; the render itself only reads the cache). */
  readonly inferenceCalls: number;
  readonly cacheHits: number;
  readonly posePrepass: PosePrepassInfo | null;
  /** AAC encoder priming in samples, as measured and as applied (clamped to [0, 4096]). */
  readonly aacPriming: { readonly measured: number; readonly applied: number } | null;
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

/** SHA-256 of a captured frame as RGBA (closes it). */
async function hashVideoFrame(vf: VideoFrame): Promise<string> {
  try {
    const opts = { format: 'RGBA' } as VideoFrameCopyToOptions;
    const buf = new Uint8Array(vf.allocationSize(opts));
    await vf.copyTo(buf, opts);
    return await sha256Hex(buf);
  } finally {
    vf.close();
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
  // Dev-only teeth probe: production builds drop this branch, so Math.random never reaches a render.
  const features =
    import.meta.env.DEV && o.probeRandom
      ? { at: (c: FrameClock) => ({ ...featureSource.at(c), low: featureSource.at(c).low + Math.random() * 1e-3 }) }
      : featureSource;
  const m = o.musical;
  const musical = new OfflineMusicalTimeSource(m.bpm, m.downbeatOffsetMs, m.beatsPerBar);
  const params = (clock: FrameClock) =>
    resolveParams(registry, { params: preset.params, mappings: preset.mappings, features: features.at(clock), musical: musical.at(clock) });
  const avOffsetUs = offsetMsToUs(o.offsetMs);

  let renderer: THREE.WebGPURenderer | null = null;
  let sim: PoseParticleSim | null = null;
  let source: VideoFrameSource | null = null;
  let cached: CachedPoseProvider | null = null;
  let timedPose: TimedPoseProvider | null = null;
  let posePrepass: PosePrepassInfo | null = null;
  try {
    let video: VideoFrameSource | null = null;
    let decodeMs = 0;
    if (project.video) {
      source = await VideoFrameSource.open(project.video, o.endMode);
      const src = source;

      // Pose pre-pass: fill the cache in source order before rendering anything.
      const inner = o.poseInner ?? (() => {
        const mp = new MediaPipePoseProvider(o.poseConfig);
        return { provider: mp, modelId: mp.modelId };
      })();
      const videoHash = project.videoHash ?? 'unhashed';
      const poseOptions = { maxPeople: 1, segmentation: true };
      const totalFrames = frameCountForSamples(project.song.sampleCount, fps, project.song.sampleRate);
      const untilUs = o.endMode === 'loop' ? Infinity : sourceTimeUs(totalFrames - 1, fps, avOffsetUs);
      const p0 = performance.now();
      let estimate = 0;
      try {
        const r = await runPosePrepass({
          store: o.poseStore,
          videoHash,
          modelId: inner.modelId,
          provider: inner.provider,
          options: poseOptions,
          untilUs,
          signal: o.signal,
          frames: () => {
            // Progress estimate only; a failure here just leaves totalFrames = framesDone.
            src.frameCount().then(
              (n) => {
                const span = src.durationUs > 0 ? (untilUs - src.firstUs) / src.durationUs : 1;
                estimate = Math.max(1, Math.ceil(n * Math.min(1, Math.max(0, span))));
              },
              () => {},
            );
            return src.frames();
          },
          onFrame: o.onPoseProgress
            ? (done) => {
                const elapsedSec = (performance.now() - p0) / 1000;
                const total = Math.max(done, estimate);
                const rate = elapsedSec > 0 ? done / elapsedSec : 0;
                o.onPoseProgress!({ framesDone: done, totalFrames: total, elapsedSec, renderFps: rate, etaSec: rate > 0 ? (total - done) / rate : Infinity });
              }
            : undefined,
        });
        posePrepass = { ran: r.ran, frames: r.detections, elapsedSec: (performance.now() - p0) / 1000 };
      } finally {
        // Frees the model (MediaPipe worker) before the render allocates its GPU resources.
        inner.provider.dispose();
      }
      cached = new CachedPoseProvider(inner.provider, o.poseStore, videoHash, inner.modelId, true);
      const smoothing = smoothingFromParams({ ...registry.defaults(), ...preset.params });
      timedPose = new TimedPoseProvider(new SmoothedPoseProvider(cached, smoothing, fps));
      await timedPose.init(poseOptions);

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
    }

    renderer = await createRenderer(canvas, width, height);
    const device = (renderer.backend as unknown as { device: GPUDevice }).device;
    sim = new PoseParticleSim();
    await sim.init({ renderer }, { count: o.count, width, height, seed: preset.seed });

    const hashes: string[] = [];
    let captured: Promise<string> | null = null;
    const mp4 = new Mp4EncoderSink({
      target: o.target,
      audio: project.song,
      // Clone the exact frame handed to the encoder; hashed below, after the sync capture.
      onCapture: o.hashFrames ? (vf) => void (captured = hashVideoFrame(vf.clone())) : undefined,
    });
    let simGpuMs = 0;
    const sink: FrameSink = {
      begin: (i) => mp4.begin(i),
      async writeFrame(f) {
        // Capture first, in the same task as sim.render(): nothing awaits before it.
        const written = mp4.writeFrame(f);
        if (o.profile) {
          const g = performance.now();
          await device.queue.onSubmittedWorkDone();
          simGpuMs += performance.now() - g;
        }
        if (captured) {
          const h = captured;
          captured = null;
          hashes.push(await h);
        }
        await written;
      },
      end: () => mp4.end(),
      abort: (r) => mp4.abort(r),
    };

    let simCpuMs = 0;
    const s = sim;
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
      avOffsetUs,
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
          poseMs: (timedPose?.ms ?? 0) + (posePrepass ? posePrepass.elapsedSec * 1000 : 0),
          decodeMs,
          simCpuMs,
          simGpuMs,
          captureMs: mp4.timing.captureMs,
          encodeWaitMs: mp4.timing.waitMs,
        }
      : null;
    return {
      ...r,
      inferenceCalls: posePrepass?.frames ?? 0,
      cacheHits: cached?.counters.hits ?? 0,
      posePrepass,
      aacPriming: mp4.aacPriming,
      hashes,
      codec: mp4.videoCodec,
      bytes: o.target.bytesWritten(),
      profile,
    };
  } catch (e) {
    // Any failure (decode, unsupported codec, renderer/sim init, pre-pass, cancel) releases the
    // output: abort the writable and drop a new file. No-op if the sink already discarded it.
    await o.target.discard().catch(() => {});
    throw e;
  } finally {
    timedPose?.dispose();
    await source?.dispose();
    sim?.dispose();
    void renderer?.dispose().catch(() => {});
  }
}
