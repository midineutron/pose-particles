/** Pure helpers that turn MediaPipe output into core PoseFrame pieces. Worker-safe, no DOM. */
import { LANDMARK_STRIDE, POSE_LANDMARK_COUNT, type PoseMask } from '../core';

export interface RawLandmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

/** Confidence of one detected pose: mean landmark visibility (MediaPipe exposes no per-pose score). */
export function poseConfidence(pose: readonly RawLandmark[]): number {
  if (pose.length === 0) return 0;
  let s = 0;
  for (const l of pose) s += l.visibility ?? 0;
  return s / pose.length;
}

/** Indices of the `keep` most confident poses, best first. Ties keep MediaPipe order. */
export function rankPoses(poses: readonly (readonly RawLandmark[])[], keep: number): number[] {
  return poses
    .map((p, i) => ({ i, c: poseConfidence(p) }))
    .sort((a, b) => b.c - a.c || a.i - b.i)
    .slice(0, Math.max(0, keep))
    .map((e) => e.i);
}

/** Pack poses into the core flat layout [x, y, z, visibility] * 33 per person. */
export function packLandmarks(poses: readonly (readonly RawLandmark[])[]): Float32Array {
  const out = new Float32Array(poses.length * POSE_LANDMARK_COUNT * LANDMARK_STRIDE);
  poses.forEach((pose, p) => {
    for (let i = 0; i < POSE_LANDMARK_COUNT; i++) {
      const l = pose[i];
      if (!l) continue;
      const o = (p * POSE_LANDMARK_COUNT + i) * LANDMARK_STRIDE;
      out[o] = l.x;
      out[o + 1] = l.y;
      out[o + 2] = l.z;
      out[o + 3] = l.visibility ?? 0;
    }
  });
  return out;
}

/** Output size with the long edge scaled to `longEdge` (never upscales), aspect preserved. */
export function maskSize(srcW: number, srcH: number, longEdge: number): { width: number; height: number } {
  const scale = Math.min(1, longEdge / Math.max(srcW, srcH));
  return { width: Math.max(1, Math.round(srcW * scale)), height: Math.max(1, Math.round(srcH * scale)) };
}

/**
 * Area-average downscale of a 0..1 float mask to `longEdge`, quantized to
 * 0..255. Every source pixel contributes to exactly one destination pixel.
 */
export function downscaleMask(src: Float32Array, srcW: number, srcH: number, longEdge: number): PoseMask {
  const { width, height } = maskSize(srcW, srcH, longEdge);
  const sum = new Float32Array(width * height);
  const cnt = new Uint32Array(width * height);
  for (let y = 0; y < srcH; y++) {
    const dy = Math.min(height - 1, Math.floor((y * height) / srcH));
    const row = dy * width;
    const srow = y * srcW;
    for (let x = 0; x < srcW; x++) {
      const d = row + Math.min(width - 1, Math.floor((x * width) / srcW));
      sum[d]! += src[srow + x]!;
      cnt[d]!++;
    }
  }
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) {
    const v = cnt[i]! > 0 ? sum[i]! / cnt[i]! : 0;
    data[i] = Math.round(Math.min(1, Math.max(0, v)) * 255);
  }
  return { width, height, data };
}
