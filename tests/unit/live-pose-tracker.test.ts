import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyPose, type PoseFrame, type PoseInputFrame, type PoseProviderOptions } from '../../src/core';
import { LivePoseTracker, type TrackerPoseProvider } from '../../src/live/poseTracker';
import { DEFAULT_POSE_SMOOTHING } from '../../src/pose';

/** Provider whose worker "lost its GL context": every detect fails until it is rebuilt. */
class FakeProvider implements TrackerPoseProvider {
  disposed = false;
  calls = 0;
  constructor(private readonly broken: boolean) {}
  async init(_o: PoseProviderOptions): Promise<void> {}
  async detect(_f: PoseInputFrame, ts: number): Promise<PoseFrame> {
    this.calls++;
    // A real detection is a worker round trip (a macrotask); an all-microtask loop would starve the timers.
    await new Promise((r) => setTimeout(r, 1));
    if (this.disposed) throw new Error('disposed');
    if (this.broken) throw new Error('WebGL context lost');
    return { ...emptyPose(ts, 640, 360), present: true, personCount: 1 };
  }
  dispose(): void {
    this.disposed = true;
  }
}

const video = { readyState: 4, videoWidth: 640, currentTime: 0 } as unknown as HTMLVideoElement;

beforeEach(() => {
  vi.stubGlobal(
    'VideoFrame',
    class {
      close(): void {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('LivePoseTracker recovery', () => {
  it('rebuilds the provider after maxErrors consecutive failures, then detects again', async () => {
    const made: FakeProvider[] = [];
    const t = new LivePoseTracker({}, () => DEFAULT_POSE_SMOOTHING, {
      maxErrors: 3,
      createProvider: () => {
        const p = new FakeProvider(made.length === 0);
        made.push(p);
        return p;
      },
    });
    t.attach(video, 'wallclock');
    await vi.waitFor(() => expect(t.stats.detections).toBeGreaterThan(0), { timeout: 3000 });
    t.dispose();
    expect(made.length).toBe(2);
    expect(made[0]!.calls).toBe(3);
    expect(made[0]!.disposed).toBe(true);
    expect(t.stats.restarts).toBe(1);
    expect(t.stats.error).toBeNull();
    expect(t.pose().present).toBe(true);
  });

  it('restart() swaps in a fresh provider and keeps the held pose', async () => {
    const made: FakeProvider[] = [];
    const t = new LivePoseTracker({}, () => DEFAULT_POSE_SMOOTHING, {
      createProvider: () => {
        const p = new FakeProvider(false);
        made.push(p);
        return p;
      },
    });
    t.attach(video, 'wallclock');
    await vi.waitFor(() => expect(t.stats.detections).toBeGreaterThan(0));
    t.restart();
    expect(t.pose().present).toBe(true);
    expect(made[0]!.disposed).toBe(true);
    const n = t.stats.detections;
    await vi.waitFor(() => expect(t.stats.detections).toBeGreaterThan(n + 2));
    t.dispose();
    expect(made.length).toBe(2);
    expect(t.stats.restarts).toBe(1);
  });
});
