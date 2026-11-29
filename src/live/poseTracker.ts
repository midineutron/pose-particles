/**
 * Asynchronous pose for the real-time path. Detection (~25-45 ms on GPU)
 * cannot block a 60 Hz tick, so a separate loop grabs the newest video frame
 * whenever the detector is idle, and the engine reads `pose()` (the latest
 * smoothed result) every tick. When the video stalls (camera lost / muted,
 * paused preview) the last pose is simply held.
 *
 * Timestamps: 'media' uses the element's currentTime (preview of a file);
 * 'wallclock' uses performance.now() (camera). Both are integer microseconds;
 * the worker keeps MediaPipe's own timestamps strictly increasing.
 *
 * Recovery: after `maxErrors` consecutive failures (e.g. the worker's GL
 * context died with a GPU reset) the provider is disposed and re-initialized;
 * restart() does the same on demand (the engine recovered from device loss).
 * The last pose is held meanwhile.
 */
import { emptyPose, type PoseFrame, type PoseProvider } from '../core';
import {
  DEFAULT_POSE_CONFIG,
  MediaPipePoseProvider,
  PoseSmoother,
  type MediaPipePoseConfig,
  type PoseSmoothingParams,
} from '../pose';

/** Lighter model for live use (lower latency than the offline default, heavy). */
export const LIVE_MODEL_ID = 'pose_landmarker_full/float16/1';
export const LIVE_MODEL_URL = `https://storage.googleapis.com/mediapipe-models/pose_landmarker/${LIVE_MODEL_ID}/pose_landmarker_full.task`;
/** SHA-256 of LIVE_MODEL_URL (9398198 bytes). */
export const LIVE_MODEL_SHA256 = '5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1';

export type LivePoseModel = 'full' | 'heavy';

export function livePoseConfig(model: LivePoseModel): Partial<MediaPipePoseConfig> {
  const c = DEFAULT_POSE_CONFIG;
  return model === 'full'
    ? { modelId: LIVE_MODEL_ID, modelUrl: LIVE_MODEL_URL, modelSha256: LIVE_MODEL_SHA256 }
    : { modelId: c.modelId, modelUrl: c.modelUrl, modelSha256: c.modelSha256 };
}

export type TimestampMode = 'media' | 'wallclock';

export interface PoseTrackerStats {
  detections: number;
  /** Median-ish recent inference time (exponential average), ms. */
  inferenceMs: number;
  /** Detections per second over the last second. */
  rate: number;
  error: string | null;
  /** Provider rebuilds (consecutive errors or restart()). */
  restarts: number;
  /** performance.now() when the current model load started, or null once loaded or failed. */
  loadingSince: number | null;
}

/** A PoseProvider that may report its own inference time (MediaPipePoseProvider does). */
export type TrackerPoseProvider = PoseProvider & { readonly lastInferenceMs?: number };

export interface LivePoseTrackerOptions {
  /** Consecutive detect / init failures before the provider is rebuilt (default 5). */
  readonly maxErrors?: number;
  /** Provider factory (default MediaPipePoseProvider; tests inject fakes). */
  readonly createProvider?: (config: Partial<MediaPipePoseConfig>) => TrackerPoseProvider;
}

export class LivePoseTracker {
  readonly stats: PoseTrackerStats = { detections: 0, inferenceMs: 0, rate: 0, error: null, restarts: 0, loadingSince: null };
  private provider: TrackerPoseProvider | null = null;
  private ready: Promise<void> | null = null;
  private readonly smoother: PoseSmoother;
  private latest: PoseFrame = emptyPose();
  private video: HTMLVideoElement | null = null;
  private mode: TimestampMode = 'wallclock';
  private running = false;
  private lastMediaTime = -1;
  private rateWindow: number[] = [];
  private errors = 0;
  private readonly maxErrors: number;
  private readonly createProvider: (config: Partial<MediaPipePoseConfig>) => TrackerPoseProvider;
  /** When false, pose() returns empty (e.g. preview before the video starts). */
  visible = true;

  constructor(
    private readonly config: Partial<MediaPipePoseConfig>,
    private readonly smoothing: () => PoseSmoothingParams,
    opts: LivePoseTrackerOptions = {},
  ) {
    this.smoother = new PoseSmoother(smoothing(), 30);
    this.maxErrors = opts.maxErrors ?? 5;
    this.createProvider = opts.createProvider ?? ((c) => new MediaPipePoseProvider(c));
  }

  /** Load the model (idempotent until restart()). */
  init(): Promise<void> {
    if (!this.ready) {
      this.provider = this.createProvider(this.config);
      this.stats.loadingSince = performance.now();
      this.ready = this.provider.init({ maxPeople: 1, segmentation: true });
      this.ready.then(
        () => (this.stats.loadingSince = null),
        (e: unknown) => {
          this.stats.loadingSince = null;
          this.stats.error = String(e);
        },
      );
    }
    return this.ready;
  }

  /** Dispose the provider (terminating its worker) and load a fresh one on the next detection. */
  restart(): void {
    this.errors = 0;
    this.stats.restarts++;
    this.provider?.dispose();
    this.provider = null;
    this.ready = null;
  }

  private fail(e: unknown): void {
    this.stats.error = String(e);
    if (++this.errors >= this.maxErrors) this.restart();
  }

  /** Track frames from `video` (null detaches; the last pose is held). */
  attach(video: HTMLVideoElement | null, mode: TimestampMode): void {
    this.video = video;
    this.mode = mode;
    this.lastMediaTime = -1;
    if (video && !this.running) {
      this.running = true;
      void this.run();
    }
  }

  /** Drop the held pose (e.g. a new video was loaded). */
  clear(): void {
    this.latest = emptyPose();
    this.smoother.reset();
  }

  pose(): PoseFrame {
    return this.visible ? this.latest : EMPTY;
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        await this.init();
      } catch (e) {
        if (this.running) this.fail(e);
        await sleep(100);
        continue;
      }
      const v = this.video;
      const p = this.provider;
      if (!v || !p || v.readyState < 2 || v.videoWidth === 0 || (this.mode === 'media' && v.currentTime === this.lastMediaTime)) {
        await sleep(8);
        continue;
      }
      let frame: VideoFrame;
      try {
        frame = new VideoFrame(v, { timestamp: 0 });
      } catch {
        await sleep(8);
        continue;
      }
      const mediaTime = v.currentTime;
      const ts = this.mode === 'media' ? Math.round(mediaTime * 1e6) : Math.round(performance.now() * 1000);
      try {
        const raw = await p.detect(frame, ts);
        this.lastMediaTime = mediaTime;
        this.smoother.setParams(this.smoothing());
        if (this.video === v) this.latest = this.smoother.apply(raw);
        this.stats.detections++;
        const ms = p.lastInferenceMs ?? 0;
        this.stats.inferenceMs = this.stats.inferenceMs ? this.stats.inferenceMs * 0.9 + ms * 0.1 : ms;
        const now = performance.now();
        this.rateWindow.push(now);
        while (this.rateWindow.length && this.rateWindow[0]! < now - 1000) this.rateWindow.shift();
        this.stats.rate = this.rateWindow.length;
        this.stats.error = null;
        this.errors = 0;
      } catch (e) {
        // A failure from a provider that restart() already replaced does not count against the new one.
        if (p === this.provider) this.fail(e);
        await sleep(100);
      } finally {
        frame.close();
      }
    }
  }

  dispose(): void {
    this.running = false;
    this.video = null;
    this.provider?.dispose();
    this.provider = null;
    this.ready = null;
  }
}

const EMPTY = emptyPose();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
