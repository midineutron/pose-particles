import { LANDMARK_STRIDE, PERSON_STRIDE, POSE_BONES, PoseLandmark as L, emptyPose, type PoseFrame } from '../core';

export interface SyntheticPoseOptions {
  /** Output frame rate the generator is indexed by. */
  readonly fps: number;
  /** Source video frame rate; output frames map to the latest source frame at or before them. Default = fps. */
  readonly sourceFps?: number;
  /** Source aspect (width / height). Default 16 / 9. */
  readonly aspect?: number;
  /** Mask resolution. Default 256 x round(256 / aspect). */
  readonly maskWidth?: number;
  /** First output frame with a body (earlier frames: no person, like before video start). Default 0. */
  readonly startFrame?: number;
  /** Motion amount, 0 = static pose, 1 = dancing. Default 1. */
  readonly motion?: number;
  /** Emit no mask (exercises the capsule fallback). Default false. */
  readonly noMask?: boolean;
}

type V2 = readonly [number, number];
const TAU = Math.PI * 2;

/** Capsule radii in body-height units, per POSE_BONES index range. */
export function syntheticBoneRadius(b: number): number {
  if (b < 4) return 0.05; // torso edges
  if (b === 4 || b === 10) return 0.032; // upper arms
  if (b === 5 || b === 11) return 0.026; // forearms
  if (b < 16) return 0.016; // hands
  if (b === 16 || b === 21) return 0.05; // thighs
  if (b === 17 || b === 22) return 0.038; // shins
  if (b < 26) return 0.018; // feet
  return 0.012; // face
}

/**
 * Deterministic animated skeleton + bone-capsule mask, a pure function of the
 * output frame index. Used by tests and the dev page in place of MediaPipe.
 */
export class SyntheticPose {
  private readonly fps: number;
  private readonly sourceFps: number;
  private readonly aspect: number;
  private readonly mw: number;
  private readonly mh: number;
  private readonly startFrame: number;
  private readonly noMask: boolean;
  motion: number;

  constructor(opts: SyntheticPoseOptions) {
    this.fps = opts.fps;
    this.sourceFps = opts.sourceFps ?? opts.fps;
    this.aspect = opts.aspect ?? 16 / 9;
    this.mw = opts.maskWidth ?? 256;
    this.mh = Math.round(this.mw / this.aspect);
    this.startFrame = opts.startFrame ?? 0;
    this.motion = opts.motion ?? 1;
    this.noMask = opts.noMask ?? false;
  }

  at(frameIndex: number): PoseFrame {
    // Latest source frame at or before this output frame (integer math).
    const srcFrame = Math.floor((frameIndex * this.sourceFps) / this.fps);
    const ts = Math.round((srcFrame * 1e6) / this.sourceFps);
    if (frameIndex < this.startFrame) return emptyPose(ts, this.mw * 4, this.mh * 4);
    const joints = this.joints(srcFrame / this.sourceFps);
    const landmarks = new Float32Array(PERSON_STRIDE);
    joints.forEach(([x, y], j) => {
      const o = j * LANDMARK_STRIDE;
      landmarks[o] = 0.5 + x / this.aspect;
      landmarks[o + 1] = y;
      landmarks[o + 2] = 0;
      landmarks[o + 3] = 1;
    });
    return {
      present: true,
      personCount: 1,
      landmarks,
      mask: this.noMask ? null : { width: this.mw, height: this.mh, data: this.rasterize(joints) },
      sourceTimestampUs: ts,
      sourceWidth: this.mw * 4,
      sourceHeight: this.mh * 4,
    };
  }

  /** 33 joints in body units: x right from center, y down, both in image-height units. */
  private joints(t: number): V2[] {
    const m = this.motion;
    const s = (f: number, ph = 0) => Math.sin(TAU * f * t + ph) * m;
    const cx = 0.06 * s(0.23);
    const cy = 0.015 * s(1.0);
    const p = (x: number, y: number): V2 => [cx + x, cy + y];
    const out: V2[] = new Array(33);
    const limb = (root: V2, a0: number, l0: number, a1: number, l1: number): [V2, V2] => {
      const mid: V2 = [root[0] + Math.sin(a0) * l0, root[1] + Math.cos(a0) * l0];
      const end: V2 = [mid[0] + Math.sin(a0 + a1) * l1, mid[1] + Math.cos(a0 + a1) * l1];
      return [mid, end];
    };
    const nose = p(0.01 * s(0.5), 0.17);
    out[L.nose] = nose;
    const face = (dx: number, dy: number): V2 => [nose[0] + dx, nose[1] + dy];
    out[L.leftEyeInner] = face(0.012, -0.018); out[L.leftEye] = face(0.022, -0.02); out[L.leftEyeOuter] = face(0.032, -0.019);
    out[L.rightEyeInner] = face(-0.012, -0.018); out[L.rightEye] = face(-0.022, -0.02); out[L.rightEyeOuter] = face(-0.032, -0.019);
    out[L.leftEar] = face(0.05, -0.005); out[L.rightEar] = face(-0.05, -0.005);
    out[L.mouthLeft] = face(0.016, 0.03); out[L.mouthRight] = face(-0.016, 0.03);
    const ls = p(0.1, 0.3), rs = p(-0.1, 0.3), lh = p(0.065, 0.56), rh = p(-0.065, 0.56);
    out[L.leftShoulder] = ls; out[L.rightShoulder] = rs; out[L.leftHip] = lh; out[L.rightHip] = rh;
    // Arms: swing out and up, elbows bend.
    const [le, lw] = limb(ls, 0.5 + 1.3 * (0.5 + 0.5 * s(0.5)), 0.15, 0.4 + 0.8 * (0.5 + 0.5 * s(0.9, 1)), 0.14);
    const [re, rw] = limb(rs, -(0.5 + 1.3 * (0.5 + 0.5 * s(0.5, Math.PI))), 0.15, -(0.4 + 0.8 * (0.5 + 0.5 * s(0.7, 2))), 0.14);
    out[L.leftElbow] = le; out[L.leftWrist] = lw; out[L.rightElbow] = re; out[L.rightWrist] = rw;
    const hand = (e: V2, w: V2, side: number, off: number): V2 => {
      const dx = w[0] - e[0], dy = w[1] - e[1];
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      return [w[0] + ux * 0.05 - uy * off * side, w[1] + uy * 0.05 + ux * off * side];
    };
    out[L.leftPinky] = hand(le, lw, 1, 0.02); out[L.leftIndex] = hand(le, lw, 1, -0.01); out[L.leftThumb] = hand(le, lw, 1, -0.03);
    out[L.rightPinky] = hand(re, rw, -1, 0.02); out[L.rightIndex] = hand(re, rw, -1, -0.01); out[L.rightThumb] = hand(re, rw, -1, -0.03);
    // Legs: small alternating steps.
    const [lk, la] = limb(lh, 0.05 + 0.25 * Math.max(0, s(0.5)), 0.17, -0.5 * Math.max(0, s(0.5)), 0.17);
    const [rk, ra] = limb(rh, -0.05 - 0.25 * Math.max(0, s(0.5, Math.PI)), 0.17, 0.5 * Math.max(0, s(0.5, Math.PI)), 0.17);
    out[L.leftKnee] = lk; out[L.leftAnkle] = la; out[L.rightKnee] = rk; out[L.rightAnkle] = ra;
    out[L.leftHeel] = [la[0] - 0.01, la[1] + 0.02]; out[L.leftFootIndex] = [la[0] + 0.05, la[1] + 0.03];
    out[L.rightHeel] = [ra[0] + 0.01, ra[1] + 0.02]; out[L.rightFootIndex] = [ra[0] - 0.05, ra[1] + 0.03];
    return out;
  }

  /** Union of bone capsules + head disc + torso core, soft 1-pixel edge. */
  private rasterize(joints: V2[]): Uint8Array {
    const { mw, mh } = this;
    const data = new Uint8Array(mw * mh);
    // Body units (height) -> mask pixels: x px = u * mw = (0.5 + x / aspect) * mw; since mw / aspect = mh, both axes scale by mh.
    const toPx = (v: V2): V2 => [(0.5 + v[0] / this.aspect) * mw, v[1] * mh];
    const capsule = (a: V2, b: V2, rUnits: number) => {
      const pa = toPx(a), pb = toPx(b), r = rUnits * mh;
      const x0 = Math.max(0, Math.floor(Math.min(pa[0], pb[0]) - r - 1)), x1 = Math.min(mw - 1, Math.ceil(Math.max(pa[0], pb[0]) + r + 1));
      const y0 = Math.max(0, Math.floor(Math.min(pa[1], pb[1]) - r - 1)), y1 = Math.min(mh - 1, Math.ceil(Math.max(pa[1], pb[1]) + r + 1));
      const dx = pb[0] - pa[0], dy = pb[1] - pa[1];
      const ll = dx * dx + dy * dy || 1;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const qx = x + 0.5 - pa[0], qy = y + 0.5 - pa[1];
          const t = Math.min(1, Math.max(0, (qx * dx + qy * dy) / ll));
          const d = Math.hypot(qx - dx * t, qy - dy * t);
          const v = Math.round(Math.min(1, Math.max(0, r - d + 0.5)) * 255);
          const i = y * mw + x;
          if (v > data[i]!) data[i] = v;
        }
      }
    };
    POSE_BONES.forEach(([a, b], i) => capsule(joints[a]!, joints[b]!, syntheticBoneRadius(i)));
    const mid = (a: V2, b: V2): V2 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    capsule(mid(joints[L.leftShoulder]!, joints[L.rightShoulder]!), mid(joints[L.leftHip]!, joints[L.rightHip]!), 0.085);
    capsule(joints[L.nose]!, joints[L.nose]!, 0.07);
    capsule(joints[L.nose]!, mid(joints[L.leftShoulder]!, joints[L.rightShoulder]!), 0.03);
    return data;
  }
}
