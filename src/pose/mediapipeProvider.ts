/**
 * PoseProvider backed by MediaPipe Pose Landmarker in a Web Worker.
 *
 * Requests are processed one at a time in call order. Offline callers await
 * each detect() in output order; live callers should skip frames while
 * `busy` is true instead of queueing. The worker keeps MediaPipe timestamps
 * strictly increasing even if the caller repeats or rewinds timestamps.
 */
import type { PoseFrame, PoseInputFrame, PoseProvider, PoseProviderOptions } from '../core';
import { DEFAULT_POSE_CONFIG, poseCacheModelId, type MediaPipePoseConfig } from './config';
import type { FromWorker, ToWorker } from './protocol';

export class MediaPipePoseProvider implements PoseProvider {
  readonly config: MediaPipePoseConfig;
  /** Inference time of the last detect() inside the worker, ms (excludes messaging). */
  lastInferenceMs = 0;
  private worker: Worker | undefined;
  private nextId = 1;
  private pending = new Map<number, { resolve: (m: FromWorker) => void; reject: (e: Error) => void }>();
  private inFlight = 0;

  constructor(config: Partial<MediaPipePoseConfig> = {}) {
    this.config = { ...DEFAULT_POSE_CONFIG, ...config };
  }

  /** Cache identity for CachedPoseProvider. */
  get modelId(): string {
    return poseCacheModelId(this.config);
  }

  get busy(): boolean {
    return this.inFlight > 0;
  }

  private call(msg: ToWorker & { id: number }): Promise<FromWorker> {
    const w = this.worker;
    if (!w) return Promise.reject(new Error('MediaPipePoseProvider: not initialized'));
    this.inFlight++;
    return new Promise<FromWorker>((resolve, reject) => {
      this.pending.set(msg.id, { resolve, reject });
      w.postMessage(msg);
    }).finally(() => this.inFlight--);
  }

  async init(options: PoseProviderOptions): Promise<void> {
    if (!this.worker) {
      this.worker = new Worker(new URL('./pose.worker.ts', import.meta.url), { type: 'module', name: 'pose' });
      this.worker.onmessage = (e: MessageEvent<FromWorker>) => {
        const p = this.pending.get(e.data.id);
        if (!p) return;
        this.pending.delete(e.data.id);
        if (e.data.type === 'error') p.reject(new Error(`pose worker: ${e.data.message}`));
        else p.resolve(e.data);
      };
      this.worker.onerror = (e) => {
        const err = new Error(`pose worker crashed: ${e.message}`);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
      };
    }
    await this.call({ type: 'init', id: this.nextId++, config: this.config, options });
  }

  async detect(frame: PoseInputFrame, timestampUs: number): Promise<PoseFrame> {
    // Not transferred: structured clone gives the worker its own handle, so the caller keeps ownership.
    const r = await this.call({ type: 'detect', id: this.nextId++, frame, timestampUs });
    if (r.type !== 'result') throw new Error('pose worker: unexpected reply');
    this.lastInferenceMs = r.inferenceMs;
    return r.frame;
  }

  /** Terminates the worker (and with it MediaPipe's GL context, which may be dead after a GPU reset). */
  dispose(): void {
    this.worker?.terminate();
    this.worker = undefined;
    const err = new Error('MediaPipePoseProvider disposed');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}
