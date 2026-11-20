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
 */
import { emptyPose, type PoseFrame } from '../core';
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

export type LivePoseModel = 'full' | 'heavy';

export function livePoseConfig(model: LivePoseModel): Partial<MediaPipePoseConfig> {
  return model === 'full' ? { modelId: LIVE_MODEL_ID, modelUrl: LIVE_MODEL_URL } : { modelId: DEFAULT_POSE_CONFIG.modelId, modelUrl: DEFAULT_POSE_CONFIG.modelUrl };
}

export type TimestampMode = 'media' | 'wallclock';

export interface PoseTrackerStats {
  detections: number;
  /** Median-ish recent inference time (exponential average), ms. */
  inferenceMs: number;
  /** Detections per second over the last second. */
  rate: number;
  error: string | null;
}

export class LivePoseTracker {
  readonly stats: PoseTrackerStats = { detections: 0, inferenceMs: 0, rate: 0, error: null };
  private provider: MediaPipePoseProvider | null = null;
  private ready: Promise<void> | null = null;
  private readonly smoother: PoseSmoother;
  private latest: PoseFrame = emptyPose();
  private video: HTMLVideoElement | null = null;
  private mode: TimestampMode = 'wallclock';
  private running = false;
  private lastMediaTime = -1;
  private rateWindow: number[] = [];
  /** When false, pose() returns empty (e.g. preview before the video starts). */
  visible = true;

  constructor(
    private readonly config: Partial<MediaPipePoseConfig>,
    private readonly smoothing: () => PoseSmoothingParams,
  ) {
    this.smoother = new PoseSmoother(smoothing(), 30);
  }

  /** Load the model (idempotent). */
  init(): Promise<void> {
    if (!this.ready) {
      this.provider = new MediaPipePoseProvider(this.config);
      this.ready = this.provider.init({ maxPeople: 1, segmentation: true });
      this.ready.catch((e: unknown) => (this.stats.error = String(e)));
    }
    return this.ready;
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
    await this.init().catch(() => {});
    while (this.running) {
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
        this.stats.inferenceMs = this.stats.inferenceMs ? this.stats.inferenceMs * 0.9 + p.lastInferenceMs * 0.1 : p.lastInferenceMs;
        const now = performance.now();
        this.rateWindow.push(now);
        while (this.rateWindow.length && this.rateWindow[0]! < now - 1000) this.rateWindow.shift();
        this.stats.rate = this.rateWindow.length;
        this.stats.error = null;
      } catch (e) {
        this.stats.error = String(e);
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
