/// <reference lib="webworker" />
/**
 * MediaPipe Pose Landmarker (VIDEO mode) in a module worker. Loads the ES
 * module wasm variant (`forVisionTasks(base, true)`) because module workers
 * have no importScripts.
 */
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { emptyPose, poseInputSize, type PoseFrame, type PoseMask, type PoseProviderOptions } from '../core';
import { DEFAULT_POSE_CONFIG, verifyModelBytes, type MediaPipePoseConfig } from './config';
import { downscaleMask, packLandmarks, rankPoses } from './landmarks';
import type { FromWorker, ToWorker } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let landmarker: PoseLandmarker | undefined;
let config: MediaPipePoseConfig = DEFAULT_POSE_CONFIG;
let options: PoseProviderOptions = { maxPeople: 1, segmentation: true };
/** Last timestamp handed to MediaPipe, in ms. MediaPipe requires strictly increasing values. */
let lastMs = -Infinity;
/** Added to caller timestamps after a backwards seek so MediaPipe still sees increasing time. */
let offsetMs = 0;

function post(msg: FromWorker, transfer: Transferable[] = []): void {
  self.postMessage(msg, transfer);
}

async function init(c: MediaPipePoseConfig, o: PoseProviderOptions): Promise<void> {
  config = c;
  options = o;
  landmarker?.close();
  const fileset = await FilesetResolver.forVisionTasks(c.wasmBaseUrl, true);
  landmarker = await PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { ...(await modelAsset(c)), delegate: c.delegate },
    runningMode: 'VIDEO',
    numPoses: Math.max(o.maxPeople, c.candidatePoses),
    minPoseDetectionConfidence: c.minPoseDetectionConfidence,
    minPosePresenceConfidence: c.minPosePresenceConfidence,
    minTrackingConfidence: c.minTrackingConfidence,
    outputSegmentationMasks: o.segmentation,
  });
  lastMs = -Infinity;
  offsetMs = 0;
}

/** The model by URL, or (with an expected hash) as verified bytes so MediaPipe never loads an unchecked file. */
async function modelAsset(c: MediaPipePoseConfig): Promise<{ modelAssetPath: string } | { modelAssetBuffer: Uint8Array }> {
  if (!c.modelSha256) return { modelAssetPath: c.modelUrl };
  const r = await fetch(c.modelUrl);
  if (!r.ok) throw new Error(`pose model download failed: ${r.status} ${c.modelUrl}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  await verifyModelBytes(bytes, c.modelSha256, c.modelUrl);
  return { modelAssetBuffer: bytes };
}

/** Map a caller timestamp (us) to a strictly increasing MediaPipe timestamp (ms). */
function mediapipeMs(timestampUs: number): number {
  let ms = timestampUs / 1000 + offsetMs;
  if (ms <= lastMs) {
    // Repeated frame or seek backwards: keep time moving forward by 1 ms.
    offsetMs += lastMs + 1 - ms;
    ms = lastMs + 1;
  }
  lastMs = ms;
  return ms;
}

function detect(frame: VideoFrame | ImageBitmap, timestampUs: number): { frame: PoseFrame; inferenceMs: number } {
  if (!landmarker) throw new Error('pose worker: detect before init');
  const t0 = performance.now();
  const [sw, sh] = poseInputSize(frame);
  const r = landmarker.detectForVideo(frame, mediapipeMs(timestampUs));
  try {
    const keep = rankPoses(r.landmarks, options.maxPeople);
    if (keep.length === 0) return { frame: emptyPose(timestampUs, sw, sh), inferenceMs: performance.now() - t0 };
    const landmarks = packLandmarks(keep.map((i) => r.landmarks[i]!));
    let mask: PoseMask | null = null;
    const m = r.segmentationMasks?.[keep[0]!];
    if (options.segmentation && m) mask = downscaleMask(m.getAsFloat32Array(), m.width, m.height, config.maskLongEdge);
    const out: PoseFrame = { present: true, personCount: keep.length, landmarks, mask, sourceTimestampUs: timestampUs, sourceWidth: sw, sourceHeight: sh };
    return { frame: out, inferenceMs: performance.now() - t0 };
  } finally {
    r.close();
  }
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const msg = e.data;
  if (msg.type === 'dispose') {
    landmarker?.close();
    landmarker = undefined;
    self.close();
    return;
  }
  try {
    if (msg.type === 'init') {
      await init(msg.config, msg.options);
      post({ type: 'ready', id: msg.id });
    } else {
      let result: { frame: PoseFrame; inferenceMs: number };
      try {
        result = detect(msg.frame, msg.timestampUs);
      } finally {
        // The worker owns this structured-clone copy; the caller's frame stays open.
        msg.frame.close();
      }
      const transfer: Transferable[] = [result.frame.landmarks.buffer as ArrayBuffer];
      if (result.frame.mask) transfer.push(result.frame.mask.data.buffer as ArrayBuffer);
      post({ type: 'result', id: msg.id, ...result }, transfer);
    }
  } catch (err) {
    post({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};
