import { describe, expect, it } from 'vitest';
import { NO_MUSICAL_TIME, PERSON_STRIDE, ZERO_FEATURES, type FrameSink, type ParticleSim, type PoseFrame, type PoseInputFrame, type PoseProvider } from '../../src/core';
import { loopPosition, renderOffline, type SourceFrame, type VideoFrameSource } from '../../src/offline';
import { CachedPoseProvider, MemoryPoseCacheStore } from '../../src/pose';

/** Looping 10 fps, 1 s source (10 frames), shaped like VideoFrameSource for renderOffline. */
function loopingSource(): VideoFrameSource {
  const durationUs = 1_000_000;
  const frame = { displayWidth: 640, displayHeight: 360 } as unknown as VideoFrame;
  return {
    durationUs,
    async frameAt(tUs: number): Promise<SourceFrame | null> {
      const pos = loopPosition(tUs, 0, durationUs);
      if (!pos) return null;
      const i = Math.floor(pos.timeUs / 100_000);
      return { frame, timestampUs: i * 100_000, serial: pos.cycle * 10 + i, cycle: pos.cycle };
    },
  } as unknown as VideoFrameSource;
}

class CountingProvider implements PoseProvider {
  detectCalls = 0;
  async init(): Promise<void> {}
  async detect(_f: PoseInputFrame, ts: number): Promise<PoseFrame> {
    this.detectCalls++;
    return { present: true, personCount: 1, landmarks: new Float32Array(PERSON_STRIDE), mask: null, sourceTimestampUs: ts, sourceWidth: 640, sourceHeight: 360 };
  }
  dispose(): void {}
}

const nullSim = { step() {}, render() {} } as unknown as ParticleSim;
const nullSink: FrameSink = { async begin() {}, async writeFrame() {}, async end() {}, async abort() {} };

describe('offline loop mode + pose cache', () => {
  it('two loop passes run inference only on the first pass', async () => {
    const inner = new CountingProvider();
    const pose = new CachedPoseProvider(inner, new MemoryPoseCacheStore(), 'video', 'model');
    await pose.init({ maxPeople: 1, segmentation: true });
    const seen: number[] = [];
    const r = await renderOffline({
      sim: nullSim,
      canvas: {} as OffscreenCanvas,
      fps: 30,
      audio: { sampleCount: 48_000 * 2.5, sampleRate: 48_000 }, // 2.5 passes of the 1 s video
      video: loopingSource(),
      avOffsetUs: 0,
      pose,
      features: { at: () => ZERO_FEATURES },
      musical: { at: () => NO_MUSICAL_TIME },
      params: {},
      sink: nullSink,
      onFrame: (_f, p) => seen.push(p.sourceTimestampUs),
    });
    expect(r.frames).toBe(75);
    expect(r.detectCalls).toBe(25); // once per distinct source frame per pass
    expect(inner.detectCalls).toBe(10); // only the first pass infers
    expect(pose.counters.hits).toBe(15);
    // Every pass sees raw source timestamps.
    expect(seen[30]).toBe(0);
    expect(Math.max(...seen)).toBe(900_000);
  });
});

describe('offline loop failure handling', () => {
  it('aborts the sink when begin() throws part-way (releases a half-opened output)', async () => {
    const calls: string[] = [];
    const sink: FrameSink = {
      async begin() {
        calls.push('begin');
        throw new Error('unsupported codec');
      },
      async writeFrame() {},
      async end() {},
      async abort() {
        calls.push('abort');
      },
    };
    await expect(
      renderOffline({
        sim: nullSim,
        canvas: {} as OffscreenCanvas,
        fps: 30,
        audio: { sampleCount: 48_000, sampleRate: 48_000 },
        video: null,
        avOffsetUs: 0,
        pose: null,
        features: { at: () => ZERO_FEATURES },
        musical: { at: () => NO_MUSICAL_TIME },
        params: {},
        sink,
      }),
    ).rejects.toThrow('unsupported codec');
    expect(calls).toEqual(['begin', 'abort']);
  });
});
