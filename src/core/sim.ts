import type { WebGPURenderer } from 'three/webgpu';
import type { FrameClock } from './clock';
import type { FeatureFrame } from './features';
import type { MusicalTime } from './musical';
import type { ResolvedParams } from './params';
import type { PoseFrame } from './pose';

/** Everything the simulation may read for one frame. Nothing else (no wall clock, no Math.random). */
export interface SimInput {
  readonly clock: FrameClock;
  readonly features: FeatureFrame;
  /** Pose for the source frame mapped to this output frame (latest at or before output time). */
  readonly pose: PoseFrame;
  readonly musical: MusicalTime;
  readonly params: ResolvedParams;
  /**
   * Background video image for this frame, drawn under the particles when
   * `post.videoOpacity` > 0 (placed like the pose: same image -> world mapping).
   * Offline: the decoded source VideoFrame the pose was taken from (null before
   * the video starts); it must stay open until render() returns. Live: the camera
   * <video>; preview: the playing <video>. Omitted / null = black.
   */
  readonly video?: VideoImage | null;
}

/** An image source the sim can upload as the video background. */
export type VideoImage = VideoFrame | HTMLVideoElement;

/** Construction-time config. Never hardcode any of these (4K and 1M particles must just work). */
export interface SimConfig {
  /** Particle count. */
  readonly count: number;
  /** Output width in pixels. */
  readonly width: number;
  /** Output height in pixels. */
  readonly height: number;
  /** Seed for all GPU and CPU randomness. Same seed + same inputs -> same pixels. */
  readonly seed: number;
}

/** Shared GPU context, created once by the app shell. */
export interface RenderContext {
  readonly renderer: WebGPURenderer;
}

/** RGBA8 pixels, row-major. Row order is implementation-defined but must be consistent across runs. */
export interface FramePixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/**
 * The visual engine (particles + post). Offline, live and the determinism
 * harness all drive it the same way:
 *
 *   await sim.init(ctx, config)
 *   for each frame: sim.step(input); sim.render(); [await sim.readPixels()]
 *
 * step() advances exactly one fixed timestep (1 / clock.fps). Frames must be
 * stepped in order from 0; to restart, dispose and init again.
 */
export interface ParticleSim {
  init(ctx: RenderContext, config: SimConfig): Promise<void>;
  step(input: SimInput): void;
  /** Draw the current state to the renderer's canvas (and any internal target used for readback). */
  render(): void;
  /** Change output resolution. Does not reset simulation state. */
  resize(width: number, height: number): void;
  /** Pixels of the most recent render(). Used for determinism hashing. */
  readPixels(): Promise<FramePixels>;
  dispose(): void;
}
