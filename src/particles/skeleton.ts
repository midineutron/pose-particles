import { LANDMARK_STRIDE, POSE_BONES, POSE_LANDMARK_COUNT, type PoseFrame } from '../core';

export const BONE_COUNT = POSE_BONES.length;
/** Joint speeds above this (world units / s) are treated as detection glitches and clamped. */
const MAX_JOINT_SPEED = 20;

/**
 * Image (normalized 0..1, top-left origin) to world (y up, output height = 2,
 * x in [-aspect, aspect]) placement. `fit` 0 = contain, 1 = cover.
 * Returned as world = (u - 0.5) * sx, (0.5 - v) * sy.
 */
export function imageToWorldScale(srcAspect: number, outAspect: number, fit: number): { sx: number; sy: number } {
  const contain = srcAspect <= outAspect ? 1 : outAspect / srcAspect;
  const cover = srcAspect >= outAspect ? 1 : outAspect / srcAspect;
  const k = fit >= 0.5 ? cover : contain;
  return { sx: 2 * srcAspect * k, sy: 2 * k };
}

/**
 * Turns the PoseFrame stream into per-bone world-space endpoints, endpoint
 * velocities and visibility for the GPU. Velocity is the difference between
 * consecutive *source* frames divided by their timestamp delta (data-derived,
 * never wall clock) and is held while the same source frame repeats (VFR or
 * hold-last-frame). Pure CPU and deterministic for a given input sequence.
 */
export class SkeletonTracker {
  /** BONE_COUNT x (ax, ay, bx, by). */
  readonly bones = new Float32Array(BONE_COUNT * 4);
  /** BONE_COUNT x (avx, avy, bvx, bvy). */
  readonly boneVel = new Float32Array(BONE_COUNT * 4);
  /** BONE_COUNT x min(visibility of endpoints). */
  readonly boneVis = new Float32Array(BONE_COUNT);

  private readonly joints = new Float64Array(POSE_LANDMARK_COUNT * 2);
  private readonly prevJoints = new Float64Array(POSE_LANDMARK_COUNT * 2);
  private readonly jointVel = new Float64Array(POSE_LANDMARK_COUNT * 2);
  private readonly jointVis = new Float64Array(POSE_LANDMARK_COUNT);
  private lastTs = -1;
  private hadPrev = false;
  /** Present on the last update. */
  present = false;

  /**
   * Feed the pose for this output frame. Returns true when it is a new source
   * frame (callers rebind homes only then).
   */
  update(pose: PoseFrame, sx: number, sy: number): boolean {
    const isNew = pose.sourceTimestampUs !== this.lastTs || pose.present !== this.present;
    this.present = pose.present && pose.personCount > 0 && pose.landmarks.length >= POSE_LANDMARK_COUNT * LANDMARK_STRIDE;
    if (!this.present) {
      this.hadPrev = false;
      this.jointVel.fill(0);
      this.lastTs = pose.sourceTimestampUs;
      this.writeBones();
      return isNew;
    }
    // Placement can change with params (fit) or output resize, so always re-project.
    const lm = pose.landmarks;
    for (let j = 0; j < POSE_LANDMARK_COUNT; j++) {
      const o = j * LANDMARK_STRIDE;
      this.joints[j * 2] = (lm[o]! - 0.5) * sx;
      this.joints[j * 2 + 1] = (0.5 - lm[o + 1]!) * sy;
      this.jointVis[j] = lm[o + 3]!;
    }
    if (isNew) {
      const dt = (pose.sourceTimestampUs - this.lastTs) / 1e6;
      const usable = this.hadPrev && dt > 0 && dt < 0.5;
      for (let i = 0; i < this.joints.length; i++) {
        let v = usable ? (this.joints[i]! - this.prevJoints[i]!) / dt : 0;
        if (v > MAX_JOINT_SPEED) v = MAX_JOINT_SPEED;
        else if (v < -MAX_JOINT_SPEED) v = -MAX_JOINT_SPEED;
        this.jointVel[i] = v;
      }
      this.prevJoints.set(this.joints);
      this.hadPrev = true;
      this.lastTs = pose.sourceTimestampUs;
    }
    this.writeBones();
    return isNew;
  }

  private writeBones(): void {
    for (let b = 0; b < BONE_COUNT; b++) {
      const [ja, jb] = POSE_BONES[b]!;
      const o = b * 4;
      this.bones[o] = this.joints[ja * 2]!;
      this.bones[o + 1] = this.joints[ja * 2 + 1]!;
      this.bones[o + 2] = this.joints[jb * 2]!;
      this.bones[o + 3] = this.joints[jb * 2 + 1]!;
      this.boneVel[o] = this.jointVel[ja * 2]!;
      this.boneVel[o + 1] = this.jointVel[ja * 2 + 1]!;
      this.boneVel[o + 2] = this.jointVel[jb * 2]!;
      this.boneVel[o + 3] = this.jointVel[jb * 2 + 1]!;
      this.boneVis[b] = this.present ? Math.min(this.jointVis[ja]!, this.jointVis[jb]!) : 0;
    }
  }
}
