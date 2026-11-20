/**
 * PoseProvider decorator applying one-euro smoothing after the inner provider
 * (normally CachedPoseProvider, so the cache keeps raw detections). One
 * instance per render: smoother state depends only on the frame sequence.
 */
import type { PoseFrame, PoseInputFrame, PoseProvider, PoseProviderOptions } from '../core';
import { PoseSmoother, type PoseSmoothingParams } from './oneEuro';

export class SmoothedPoseProvider implements PoseProvider {
  private readonly smoother: PoseSmoother;

  constructor(
    readonly inner: PoseProvider,
    params: PoseSmoothingParams,
    fps: number,
  ) {
    this.smoother = new PoseSmoother(params, fps);
  }

  init(options: PoseProviderOptions): Promise<void> {
    return this.inner.init(options);
  }

  async detect(frame: PoseInputFrame, timestampUs: number): Promise<PoseFrame> {
    return this.smoother.apply(await this.inner.detect(frame, timestampUs));
  }

  dispose(): void {
    this.inner.dispose();
  }
}
