/**
 * Offline render loop: one fixed tick per output frame, driven only by the
 * frame index. Per frame:
 *   source frame (VFR, offset applied) -> pose -> features.at -> musical.at
 *   -> sim.step -> sim.render -> sink.writeFrame (encoder backpressure).
 * The source frame is also the sim's video background (SimInput.video): it is
 * borrowed from the VideoFrameSource and stays open until the next frameAt(),
 * i.e. through step + render (where it is uploaded); null before the video starts.
 * The song sets the length: frameCountForSamples(sampleCount, fps, sampleRate).
 * Wall clock is read only for progress / ETA reporting, never fed to the sim.
 */
import {
  emptyPose,
  frameCountForSamples,
  frameToTimestampUs,
  makeFrameClock,
  type FeatureSource,
  type FrameClock,
  type FrameSink,
  type MusicalTimeSource,
  type ParticleSim,
  type PoseFrame,
  type PoseProvider,
  type ResolvedParams,
} from '../core';
import { sourceTimeUs } from './timing';
import type { VideoFrameSource } from './videoSource';

export interface RenderProgress {
  readonly framesDone: number;
  readonly totalFrames: number;
  readonly elapsedSec: number;
  /** Average render speed so far, output frames per wall-clock second. */
  readonly renderFps: number;
  /** Estimated seconds remaining (Infinity until measurable). */
  readonly etaSec: number;
}

export interface RenderResult {
  readonly frames: number;
  readonly elapsedSec: number;
  readonly renderFps: number;
  /** Number of PoseProvider.detect calls made. */
  readonly detectCalls: number;
}

export interface OfflineRenderOptions {
  /** Initialized sim (init with the same width/height as `canvas`). */
  readonly sim: ParticleSim;
  /** Canvas the sim renders into; read by the sink after each render(). */
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly fps: number;
  /** Song length: the render covers exactly this audio. */
  readonly audio: { readonly sampleCount: number; readonly sampleRate: number };
  /** Source video, or null for audio-only (no body). */
  readonly video: VideoFrameSource | null;
  /** A/V offset, integer microseconds; > 0 delays the video (see timing.ts). */
  readonly avOffsetUs: number;
  /** Called once per distinct source frame. Null = no pose (empty). */
  readonly pose: PoseProvider | null;
  readonly features: FeatureSource;
  readonly musical: MusicalTimeSource;
  readonly params: ResolvedParams | ((clock: FrameClock) => ResolvedParams);
  readonly sink: FrameSink;
  readonly signal?: AbortSignal;
  readonly onProgress?: (p: RenderProgress) => void;
  /** Progress callback period in frames (default 15). */
  readonly progressEvery?: number;
  /** Wall clock in ms, for progress only (default performance.now). */
  readonly now?: () => number;
  /** Test hook: called after each frame is stepped, before encode. */
  readonly onFrame?: (frameIndex: number, pose: PoseFrame) => void;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Render cancelled', 'AbortError');
}

export async function renderOffline(o: OfflineRenderOptions): Promise<RenderResult> {
  const { sim, canvas, fps, sink, signal } = o;
  const total = frameCountForSamples(o.audio.sampleCount, fps, o.audio.sampleRate);
  const now = o.now ?? (() => performance.now());
  const every = o.progressEvery ?? 15;
  const t0 = now();
  const progress = (done: number): RenderProgress => {
    const elapsedSec = (now() - t0) / 1000;
    const renderFps = elapsedSec > 0 ? done / elapsedSec : 0;
    return { framesDone: done, totalFrames: total, elapsedSec, renderFps, etaSec: renderFps > 0 ? (total - done) / renderFps : Infinity };
  };

  let pose: PoseFrame = emptyPose();
  let poseSerial = -1;
  let detectCalls = 0;
  try {
    if (signal?.aborted) throw abortError(signal);
    await sink.begin({ width: canvas.width, height: canvas.height, fps, totalFrames: total });
    for (let f = 0; f < total; f++) {
      if (signal?.aborted) throw abortError(signal);
      const clock = makeFrameClock(f, fps);

      let video: VideoFrame | null = null;
      if (o.video) {
        const sf = await o.video.frameAt(sourceTimeUs(f, fps, o.avOffsetUs));
        video = sf?.frame ?? null;
        if (!sf) {
          pose = emptyPose();
          poseSerial = -1;
        } else if (sf.serial !== poseSerial) {
          poseSerial = sf.serial;
          if (o.pose) {
            // Raw source timestamp, also on loop passes: it is the pose cache key, so a
            // second pass hits the cache. MediaPipe's monotonic time is the worker's job.
            pose = await o.pose.detect(sf.frame, sf.timestampUs);
            detectCalls++;
          } else {
            pose = emptyPose(sf.timestampUs, sf.frame.displayWidth, sf.frame.displayHeight);
          }
        }
      }

      const params = typeof o.params === 'function' ? o.params(clock) : o.params;
      sim.step({ clock, features: o.features.at(clock), pose, musical: o.musical.at(clock), params, video });
      sim.render();
      o.onFrame?.(f, pose);
      await sink.writeFrame({ frameIndex: f, timestampUs: frameToTimestampUs(f, fps), canvas });
      if (o.onProgress && ((f + 1) % every === 0 || f + 1 === total)) o.onProgress(progress(f + 1));
    }
    if (signal?.aborted) throw abortError(signal);
    await sink.end();
  } catch (e) {
    // Also when begin() threw part-way: it may already hold encoders and an open output stream.
    await sink.abort(e).catch(() => {});
    throw e;
  }
  const p = progress(total);
  return { frames: total, elapsedSec: p.elapsedSec, renderFps: p.renderFps, detectCalls };
}
