/**
 * Pose + segmentation contract (MediaPipe Pose Landmarker, BlazePose 33-point topology).
 *
 * Layout is flat and multi-person ready: `landmarks` holds `personCount`
 * consecutive people, each POSE_LANDMARK_COUNT * LANDMARK_STRIDE floats.
 * v1 providers emit personCount 0 or 1.
 */

export const POSE_LANDMARK_COUNT = 33;
/** Floats per landmark: x, y, z, visibility. */
export const LANDMARK_STRIDE = 4;
/** Floats per person. */
export const PERSON_STRIDE = POSE_LANDMARK_COUNT * LANDMARK_STRIDE;

/** BlazePose landmark indices. */
export const PoseLandmark = {
  nose: 0,
  leftEyeInner: 1, leftEye: 2, leftEyeOuter: 3,
  rightEyeInner: 4, rightEye: 5, rightEyeOuter: 6,
  leftEar: 7, rightEar: 8,
  mouthLeft: 9, mouthRight: 10,
  leftShoulder: 11, rightShoulder: 12,
  leftElbow: 13, rightElbow: 14,
  leftWrist: 15, rightWrist: 16,
  leftPinky: 17, rightPinky: 18,
  leftIndex: 19, rightIndex: 20,
  leftThumb: 21, rightThumb: 22,
  leftHip: 23, rightHip: 24,
  leftKnee: 25, rightKnee: 26,
  leftAnkle: 27, rightAnkle: 28,
  leftHeel: 29, rightHeel: 30,
  leftFootIndex: 31, rightFootIndex: 32,
} as const;

/** Bone list (landmark index pairs) used for binding particles and debug drawing. Order is stable; bone id = array index. */
export const POSE_BONES: readonly (readonly [number, number])[] = [
  [11, 12], [11, 23], [12, 24], [23, 24], // torso
  [11, 13], [13, 15], [15, 17], [15, 19], [15, 21], [17, 19], // left arm + hand
  [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [18, 20], // right arm + hand
  [23, 25], [25, 27], [27, 29], [29, 31], [27, 31], // left leg + foot
  [24, 26], [26, 28], [28, 30], [30, 32], [28, 32], // right leg + foot
  [0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8], [9, 10], // face
];

/** Segmentation mask, row-major, top-left origin, same aspect as the source frame. */
export interface PoseMask {
  readonly width: number;
  readonly height: number;
  /** Person confidence quantized to 0..255, length width * height. */
  readonly data: Uint8Array;
}

/** Pose result for one source video frame. Serializable (cacheable in IndexedDB, transferable from a worker). */
export interface PoseFrame {
  /** True when at least one person was detected (personCount > 0). */
  readonly present: boolean;
  /** Number of people in `landmarks`. v1: 0 or 1. */
  readonly personCount: number;
  /**
   * personCount * PERSON_STRIDE floats: [x, y, z, visibility] per landmark.
   * x, y are normalized image coords (0..1, top-left origin, may exceed range
   * when off-frame); z is MediaPipe relative depth; visibility 0..1.
   */
  readonly landmarks: Float32Array;
  /** Union person mask, or null when not present / segmentation disabled. */
  readonly mask: PoseMask | null;
  /** Timestamp of the source frame this came from, integer microseconds. */
  readonly sourceTimestampUs: number;
  /**
   * Display size of the source frame in pixels (0 when unknown, e.g. no video).
   * Placement uses this aspect, not the mask's (the mask is downscaled and rounded).
   */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

/** A pose frame with nobody in it. */
export function emptyPose(sourceTimestampUs = 0, sourceWidth = 0, sourceHeight = 0): PoseFrame {
  return { present: false, personCount: 0, landmarks: new Float32Array(0), mask: null, sourceTimestampUs, sourceWidth, sourceHeight };
}

/** Offset into `landmarks` for (person, landmark). */
export function landmarkOffset(person: number, landmark: number): number {
  return person * PERSON_STRIDE + landmark * LANDMARK_STRIDE;
}

/** Frames a PoseProvider can consume. VideoFrame / ImageBitmap are transferable to a worker. */
export type PoseInputFrame = VideoFrame | ImageBitmap;

/** Display size of a pose input frame in pixels. */
export function poseInputSize(frame: PoseInputFrame): [number, number] {
  if (typeof VideoFrame !== 'undefined' && frame instanceof VideoFrame) return [frame.displayWidth, frame.displayHeight];
  const b = frame as ImageBitmap;
  return [b.width, b.height];
}

export interface PoseProviderOptions {
  /** Upper bound on people to detect. v1 uses 1. */
  readonly maxPeople: number;
  /** Produce a segmentation mask. */
  readonly segmentation: boolean;
}

/**
 * Pose detector. Implementations may run in a Web Worker behind this interface.
 * Offline determinism comes from the per-video pose cache, not from the detector:
 * a render reads cached PoseFrames and must make zero detect() calls once cached
 * (criterion 6).
 */
export interface PoseProvider {
  init(options: PoseProviderOptions): Promise<void>;
  /**
   * Detect pose in `frame`. `timestampUs` is the source frame timestamp and is
   * echoed in PoseFrame.sourceTimestampUs (it is also the pose cache key).
   * Callers should pass increasing values, but may repeat or rewind them
   * (looped video); implementations that need strictly increasing time
   * (MediaPipe VIDEO mode) remap internally. The provider must not close
   * `frame`; ownership stays with the caller unless transferred.
   */
  detect(frame: PoseInputFrame, timestampUs: number): Promise<PoseFrame>;
  dispose(): void;
}
