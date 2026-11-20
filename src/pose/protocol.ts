/** Messages between MediaPipePoseProvider (main thread) and pose.worker.ts. */
import type { PoseFrame, PoseInputFrame, PoseProviderOptions } from '../core';
import type { MediaPipePoseConfig } from './config';

export type ToWorker =
  | { type: 'init'; id: number; config: MediaPipePoseConfig; options: PoseProviderOptions }
  | { type: 'detect'; id: number; frame: PoseInputFrame; timestampUs: number }
  | { type: 'dispose' };

export type FromWorker =
  | { type: 'ready'; id: number }
  | { type: 'result'; id: number; frame: PoseFrame; inferenceMs: number }
  | { type: 'error'; id: number; message: string };
