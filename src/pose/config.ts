import { sha256Hex } from '../core';

/**
 * MediaPipe Pose Landmarker configuration. Wasm and model load from the
 * official CDNs by default; override `wasmBaseUrl` / `modelUrl` to self-host.
 * The model binary is never committed.
 */

/** Must match the installed @mediapipe/tasks-vision version (checked by tests/unit/pose-video-hash.test.ts). */
export const TASKS_VISION_VERSION = '1.2.3';

export const DEFAULT_WASM_BASE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/wasm`;

/** Pinned model version (not `latest`) so cached detections stay valid. */
export const DEFAULT_MODEL_ID = 'pose_landmarker_heavy/float16/1';
export const DEFAULT_MODEL_URL = `https://storage.googleapis.com/mediapipe-models/pose_landmarker/${DEFAULT_MODEL_ID}/pose_landmarker_heavy.task`;
/** SHA-256 of DEFAULT_MODEL_URL (30664242 bytes). The worker refuses a model that does not match. */
export const DEFAULT_MODEL_SHA256 = '64437af838a65d18e5ba7a0d39b465540069bc8aae8308de3e318aad31fcbc7b';

/** Long edge of stored masks, in pixels. 16:9 source -> 256x144. See src/pose/README.md for the budget math. */
export const DEFAULT_MASK_LONG_EDGE = 256;

export interface MediaPipePoseConfig {
  /** Directory holding vision_wasm_module_internal.{js,wasm}. */
  readonly wasmBaseUrl: string;
  readonly modelUrl: string;
  /**
   * Expected SHA-256 (lowercase hex) of the model file, checked before the
   * model is loaded. Set it with a custom modelUrl, or null to skip the check.
   */
  readonly modelSha256: string | null;
  /** Identifies the model weights; part of the cache key. */
  readonly modelId: string;
  readonly delegate: 'GPU' | 'CPU';
  /** Masks are box-downscaled so the long edge is this many pixels. */
  readonly maskLongEdge: number;
  /**
   * Poses MediaPipe may return. More than one lets us keep the most confident
   * person instead of whichever MediaPipe found first; the output still holds
   * at most PoseProviderOptions.maxPeople.
   */
  readonly candidatePoses: number;
  readonly minPoseDetectionConfidence: number;
  readonly minPosePresenceConfidence: number;
  readonly minTrackingConfidence: number;
}

export const DEFAULT_POSE_CONFIG: MediaPipePoseConfig = {
  wasmBaseUrl: DEFAULT_WASM_BASE_URL,
  modelUrl: DEFAULT_MODEL_URL,
  modelSha256: DEFAULT_MODEL_SHA256,
  modelId: DEFAULT_MODEL_ID,
  delegate: 'GPU',
  maskLongEdge: DEFAULT_MASK_LONG_EDGE,
  candidatePoses: 2,
  minPoseDetectionConfidence: 0.5,
  minPosePresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
};

/** Throws unless `bytes` hash to `expected` (the model download was swapped or corrupted). */
export async function verifyModelBytes(bytes: Uint8Array, expected: string, url: string): Promise<void> {
  const actual = await sha256Hex(bytes);
  if (actual !== expected.toLowerCase()) {
    throw new Error(`pose model integrity check failed for ${url}: sha256 ${actual}, expected ${expected}`);
  }
}

/**
 * Cache identity of a detector configuration: everything that changes the
 * raw PoseFrame it produces. Smoothing is applied after the cache and is
 * deliberately not part of this.
 */
export function poseCacheModelId(c: MediaPipePoseConfig): string {
  return [
    c.modelId,
    c.delegate,
    `mask${c.maskLongEdge}`,
    `n${c.candidatePoses}`,
    `d${c.minPoseDetectionConfidence}`,
    `p${c.minPosePresenceConfidence}`,
    `t${c.minTrackingConfidence}`,
  ].join('|');
}
