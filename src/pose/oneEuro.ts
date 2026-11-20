/**
 * One-euro filter (Casiez et al. 2012) for pose landmarks.
 *
 * Applied AFTER the pose cache: the cache stores raw detections, so retuning
 * smoothing never invalidates it. Deterministic: dt comes from source frame
 * timestamps (or 1 / fps), never from the wall clock, so the same frame
 * sequence always yields the same output.
 */
import { LANDMARK_STRIDE, POSE_LANDMARK_COUNT, type ParamDef, type PoseFrame } from '../core';

export class OneEuroFilter {
  private prevX: number | undefined;
  private prevDx = 0;

  constructor(
    public minCutoff: number,
    public beta: number,
    public dCutoff: number,
  ) {}

  reset(): void {
    this.prevX = undefined;
    this.prevDx = 0;
  }

  get initialized(): boolean {
    return this.prevX !== undefined;
  }

  /** Last filtered value, if any. */
  get value(): number | undefined {
    return this.prevX;
  }

  /** Filter sample `x` taken `dt` seconds after the previous one (dt > 0). */
  filter(x: number, dt: number): number {
    if (this.prevX === undefined || !(dt > 0)) {
      if (this.prevX === undefined) this.prevX = x;
      return this.prevX;
    }
    const dx = (x - this.prevX) / dt;
    const edx = this.prevDx + smoothingFactor(this.dCutoff, dt) * (dx - this.prevDx);
    const cutoff = this.minCutoff + this.beta * Math.abs(edx);
    const ex = this.prevX + smoothingFactor(cutoff, dt) * (x - this.prevX);
    this.prevX = ex;
    this.prevDx = edx;
    return ex;
  }
}

/** alpha = 1 / (1 + tau / dt), tau = 1 / (2 pi cutoff). */
export function smoothingFactor(cutoff: number, dt: number): number {
  const r = 2 * Math.PI * cutoff * dt;
  return r / (r + 1);
}

export interface PoseSmoothingParams {
  /** 0 disables smoothing (raw passthrough). */
  readonly enabled: number;
  /** Hz. Lower = smoother at rest, more lag. */
  readonly minCutoff: number;
  /** Speed coefficient. Higher = less lag on fast motion. Units: normalized image coords per second. */
  readonly beta: number;
  /** Hz, cutoff for the derivative estimate. */
  readonly dCutoff: number;
  /** Landmarks below this visibility hold their last smoothed position and restart when visible again. */
  readonly visibilityThreshold: number;
}

export const POSE_SMOOTHING_PARAMS: readonly ParamDef[] = [
  { id: 'pose.smoothing.enabled', label: 'Smoothing', min: 0, max: 1, default: 1, group: 'Pose', kind: 'bool' },
  { id: 'pose.smoothing.minCutoff', label: 'Min cutoff (Hz)', min: 0.01, max: 20, default: 1.5, group: 'Pose', step: 0.01 },
  { id: 'pose.smoothing.beta', label: 'Beta', min: 0, max: 100, default: 10, group: 'Pose', step: 0.1 },
  { id: 'pose.smoothing.dCutoff', label: 'Derivative cutoff (Hz)', min: 0.01, max: 20, default: 1, group: 'Pose', step: 0.01 },
  { id: 'pose.smoothing.visibilityThreshold', label: 'Visibility threshold', min: 0, max: 1, default: 0.5, group: 'Pose', step: 0.01 },
];

const def = (id: string) => POSE_SMOOTHING_PARAMS.find((d) => d.id === id)!.default;

export const DEFAULT_POSE_SMOOTHING: PoseSmoothingParams = {
  enabled: def('pose.smoothing.enabled'),
  minCutoff: def('pose.smoothing.minCutoff'),
  beta: def('pose.smoothing.beta'),
  dCutoff: def('pose.smoothing.dCutoff'),
  visibilityThreshold: def('pose.smoothing.visibilityThreshold'),
};

/** Read smoothing params from resolved params, falling back to defaults for missing ids. */
export function smoothingFromParams(p: Readonly<Record<string, number>>): PoseSmoothingParams {
  return {
    enabled: p['pose.smoothing.enabled'] ?? DEFAULT_POSE_SMOOTHING.enabled,
    minCutoff: p['pose.smoothing.minCutoff'] ?? DEFAULT_POSE_SMOOTHING.minCutoff,
    beta: p['pose.smoothing.beta'] ?? DEFAULT_POSE_SMOOTHING.beta,
    dCutoff: p['pose.smoothing.dCutoff'] ?? DEFAULT_POSE_SMOOTHING.dCutoff,
    visibilityThreshold: p['pose.smoothing.visibilityThreshold'] ?? DEFAULT_POSE_SMOOTHING.visibilityThreshold,
  };
}

/**
 * Smooths a stream of PoseFrames for one person (person 0; extra people pass
 * through raw). Feed frames in source order. Create a fresh smoother per
 * render so output depends only on the frame sequence, fps and params.
 *
 * - dt = difference of sourceTimestampUs; falls back to 1 / fps when the
 *   timestamps are not increasing.
 * - The same source frame repeated (VFR hold) returns the previous output
 *   without advancing the filters.
 * - A timestamp going backwards (seek) or an absent person resets all filters.
 */
export class PoseSmoother {
  private readonly filters: OneEuroFilter[] = [];
  private readonly hidden = new Uint8Array(POSE_LANDMARK_COUNT);
  private lastTs: number | undefined;
  private lastOut: PoseFrame | undefined;

  constructor(
    private params: PoseSmoothingParams = DEFAULT_POSE_SMOOTHING,
    private readonly fps = 60,
  ) {
    for (let i = 0; i < POSE_LANDMARK_COUNT * 3; i++) {
      this.filters.push(new OneEuroFilter(params.minCutoff, params.beta, params.dCutoff));
    }
  }

  /** Change params. Filter state is kept, so call reset() too if exact replay matters. */
  setParams(params: PoseSmoothingParams): void {
    this.params = params;
    for (const f of this.filters) {
      f.minCutoff = params.minCutoff;
      f.beta = params.beta;
      f.dCutoff = params.dCutoff;
    }
  }

  reset(): void {
    for (const f of this.filters) f.reset();
    this.hidden.fill(0);
    this.lastTs = undefined;
    this.lastOut = undefined;
  }

  apply(frame: PoseFrame): PoseFrame {
    const ts = frame.sourceTimestampUs;
    if (this.lastOut && ts === this.lastTs) return this.lastOut;
    if (this.lastTs !== undefined && ts < this.lastTs) this.reset();
    const dt = this.lastTs !== undefined && ts > this.lastTs ? (ts - this.lastTs) / 1e6 : 1 / this.fps;
    this.lastTs = ts;

    if (!frame.present || frame.personCount < 1 || this.params.enabled < 0.5) {
      if (!frame.present) {
        for (const f of this.filters) f.reset();
        this.hidden.fill(0);
      }
      this.lastOut = frame;
      return frame;
    }

    const out = frame.landmarks.slice();
    const thr = this.params.visibilityThreshold;
    for (let i = 0; i < POSE_LANDMARK_COUNT; i++) {
      const o = i * LANDMARK_STRIDE;
      const visible = out[o + 3]! >= thr;
      for (let c = 0; c < 3; c++) {
        const f = this.filters[i * 3 + c]!;
        if (visible) {
          if (this.hidden[i]) f.reset();
          out[o + c] = f.filter(out[o + c]!, dt);
        } else if (f.initialized) {
          out[o + c] = f.value!;
        }
      }
      this.hidden[i] = visible ? 0 : 1;
    }
    this.lastOut = { ...frame, landmarks: out };
    return this.lastOut;
  }
}
