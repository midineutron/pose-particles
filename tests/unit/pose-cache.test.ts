import { describe, expect, it } from 'vitest';
import { PERSON_STRIDE, type PoseFrame, type PoseInputFrame, type PoseProvider } from '../../src/core';
import { CachedPoseProvider, MemoryPoseCacheStore, decodePoseFrame, downscaleMask, encodePoseFrame, runPosePrepass } from '../../src/pose';

/** Deterministic fake detector: landmark values derived from the timestamp. */
class FakeProvider implements PoseProvider {
  initCalls = 0;
  detectCalls = 0;
  async init(): Promise<void> {
    this.initCalls++;
  }
  async detect(_frame: PoseInputFrame, ts: number): Promise<PoseFrame> {
    this.detectCalls++;
    const lm = new Float32Array(PERSON_STRIDE).map((_, i) => ((ts / 1000 + i) % 97) / 97);
    const data = new Uint8Array(64 * 36);
    for (let y = 8; y < 30; y++) for (let x = 20; x < 44; x++) data[y * 64 + x] = 255;
    return { present: true, personCount: 1, landmarks: lm, mask: { width: 64, height: 36, data }, sourceTimestampUs: ts, sourceWidth: 1280, sourceHeight: 720 };
  }
  dispose(): void {}
}

const FAKE_FRAME = {} as PoseInputFrame;
const timestamps = Array.from({ length: 30 }, (_, i) => Math.round((i * 1e6) / 60));

async function render(provider: CachedPoseProvider): Promise<PoseFrame[]> {
  await provider.init({ maxPeople: 1, segmentation: true });
  const out: PoseFrame[] = [];
  for (const ts of timestamps) out.push(await provider.detect(FAKE_FRAME, ts));
  return out;
}

describe('pose cache', () => {
  it('codec round-trips landmarks and mask', async () => {
    const f = await new FakeProvider().detect(FAKE_FRAME, 16667);
    const back = await decodePoseFrame(await encodePoseFrame(f));
    expect(back.present).toBe(true);
    expect(back.sourceTimestampUs).toBe(16667);
    expect(Array.from(back.landmarks)).toEqual(Array.from(f.landmarks));
    expect(back.mask!.width).toBe(64);
    expect(Array.from(back.mask!.data)).toEqual(Array.from(f.mask!.data));
  });

  it('codec round-trips the source frame size', async () => {
    const f = await new FakeProvider().detect(FAKE_FRAME, 1);
    const back = await decodePoseFrame(await encodePoseFrame(f));
    expect([back.sourceWidth, back.sourceHeight]).toEqual([1280, 720]);
  });

  it('entries in an older codec version miss instead of decoding wrong', async () => {
    const store = new MemoryPoseCacheStore();
    const ts = timestamps[0]!;
    const old = await encodePoseFrame(await new FakeProvider().detect(FAKE_FRAME, ts));
    new DataView(old).setUint32(4, 1, true); // v1 header (no source size)
    await store.put({ videoHash: 'v', modelId: 'm', timestampUs: ts }, old);
    const c = new CachedPoseProvider(new FakeProvider(), store, 'v', 'm');
    expect(await c.lookup(ts)).toBeUndefined();
    await c.init({ maxPeople: 1, segmentation: true });
    const f = await c.detect(FAKE_FRAME, ts);
    expect(c.counters.inferenceCalls).toBe(1);
    expect(f.sourceWidth).toBe(1280);
    expect((await c.lookup(ts))?.sourceWidth).toBe(1280); // overwritten in the current version
  });

  it('codec round-trips an empty pose', async () => {
    const back = await decodePoseFrame(await encodePoseFrame({ present: false, personCount: 0, landmarks: new Float32Array(0), mask: null, sourceTimestampUs: 5, sourceWidth: 0, sourceHeight: 0 }));
    expect(back).toEqual({ present: false, personCount: 0, landmarks: new Float32Array(0), mask: null, sourceTimestampUs: 5, sourceWidth: 0, sourceHeight: 0 });
  });

  it('criterion 6: second render (different preset) makes zero inference calls', async () => {
    const store = new MemoryPoseCacheStore();
    const inner1 = new FakeProvider();
    const first = await render(new CachedPoseProvider(inner1, store, 'video-a', 'model-x'));
    expect(inner1.detectCalls).toBe(timestamps.length);

    // A new render (fresh provider, as a new preset would create) on the same video + model.
    const inner2 = new FakeProvider();
    const cached = new CachedPoseProvider(inner2, store, 'video-a', 'model-x');
    const second = await render(cached);
    expect(cached.counters).toEqual({ inferenceCalls: 0, hits: timestamps.length, misses: 0 });
    expect(inner2.detectCalls).toBe(0);
    expect(inner2.initCalls).toBe(0); // the model is not even loaded
    expect(second.map((f) => Array.from(f.landmarks))).toEqual(first.map((f) => Array.from(f.landmarks)));
  });

  it('a different video hash or model id misses', async () => {
    const store = new MemoryPoseCacheStore();
    await render(new CachedPoseProvider(new FakeProvider(), store, 'video-a', 'model-x'));
    for (const [v, m] of [['video-b', 'model-x'], ['video-a', 'model-y']] as const) {
      const c = new CachedPoseProvider(new FakeProvider(), store, v, m);
      await render(c);
      expect(c.counters.inferenceCalls).toBe(timestamps.length);
    }
  });

  it('partial cache only infers missing frames', async () => {
    const store = new MemoryPoseCacheStore();
    const a = new CachedPoseProvider(new FakeProvider(), store, 'v', 'm');
    await a.init({ maxPeople: 1, segmentation: true });
    for (const ts of timestamps.slice(0, 10)) await a.detect(FAKE_FRAME, ts);
    const b = new CachedPoseProvider(new FakeProvider(), store, 'v', 'm');
    await render(b);
    expect(b.counters).toEqual({ inferenceCalls: 20, hits: 10, misses: 20 });
    expect((await store.stats('v', 'm')).frames).toBe(30);
  });

  it('lookup reads without a frame and without inference', async () => {
    const store = new MemoryPoseCacheStore();
    await render(new CachedPoseProvider(new FakeProvider(), store, 'v', 'm'));
    const c = new CachedPoseProvider(new FakeProvider(), store, 'v', 'm');
    expect((await c.lookup(timestamps[3]!))?.sourceTimestampUs).toBe(timestamps[3]);
    expect(await c.lookup(123)).toBeUndefined();
    expect(c.counters.inferenceCalls).toBe(0);
  });
});

/**
 * Tracker-like fake: each detection depends on how many frames it has seen
 * since init(), like MediaPipe VIDEO mode (ROI from the previous frame).
 */
class TrackerFake implements PoseProvider {
  private seen = 0;
  detectCalls = 0;
  async init(): Promise<void> {
    this.seen = 0;
  }
  async detect(_frame: PoseInputFrame, ts: number): Promise<PoseFrame> {
    this.detectCalls++;
    const lm = new Float32Array(PERSON_STRIDE).fill(this.seen++ / 1000);
    return { present: true, personCount: 1, landmarks: lm, mask: null, sourceTimestampUs: ts, sourceWidth: 64, sourceHeight: 36 };
  }
  dispose(): void {}
}

const OPTS = { maxPeople: 1, segmentation: true };
const frames = (stopAfter = Infinity) =>
  async function* () {
    for (const [i, timestampUs] of timestamps.entries()) {
      if (i >= stopAfter) throw new DOMException('cancelled', 'AbortError');
      yield { frame: FAKE_FRAME, timestampUs };
    }
  };

async function cachedLandmarks(store: MemoryPoseCacheStore): Promise<number[]> {
  const c = new CachedPoseProvider(new TrackerFake(), store, 'v', 'm', true);
  await c.init(OPTS);
  const out: number[] = [];
  for (const ts of timestamps) out.push((await c.detect(FAKE_FRAME, ts)).landmarks[0]!);
  return out;
}

describe('pose pre-pass', () => {
  const prepass = (store: MemoryPoseCacheStore, provider: PoseProvider, o: { untilUs?: number; stopAfter?: number } = {}) =>
    runPosePrepass({ store, videoHash: 'v', modelId: 'm', provider, options: OPTS, frames: frames(o.stopAfter), untilUs: o.untilUs ?? Infinity });

  it('an interrupted pre-pass restarts from frame 0: same cache as a cold pass', async () => {
    const cold = new MemoryPoseCacheStore();
    await prepass(cold, new TrackerFake());

    const warm = new MemoryPoseCacheStore();
    await expect(prepass(warm, new TrackerFake(), { stopAfter: 15 })).rejects.toThrow('cancelled');
    expect(await warm.getPrepass('v', 'm')).toBeUndefined(); // no marker for a partial pass
    const second = new TrackerFake();
    expect(await prepass(warm, second)).toEqual({ ran: true, detections: timestamps.length });
    expect(second.detectCalls).toBe(timestamps.length); // all of it again, not just the missing half
    expect(await cachedLandmarks(warm)).toEqual(await cachedLandmarks(cold));
  });

  it('a finished pre-pass is reused; a longer range restarts from frame 0', async () => {
    const store = new MemoryPoseCacheStore();
    const half = timestamps[14]!;
    expect(await prepass(store, new TrackerFake(), { untilUs: half })).toEqual({ ran: true, detections: 15 });
    expect(await store.getPrepass('v', 'm')).toBe(half);
    expect(await prepass(store, new TrackerFake(), { untilUs: timestamps[10]! })).toEqual({ ran: false, detections: 0 });
    expect(await prepass(store, new TrackerFake())).toEqual({ ran: true, detections: timestamps.length });
    expect(await store.getPrepass('v', 'm')).toBe(Infinity);
    const cold = new MemoryPoseCacheStore();
    await prepass(cold, new TrackerFake());
    expect(await cachedLandmarks(store)).toEqual(await cachedLandmarks(cold));
  });

  it('clear() drops the marker', async () => {
    const store = new MemoryPoseCacheStore();
    await prepass(store, new TrackerFake());
    await store.clear('v', 'm');
    expect(await store.getPrepass('v', 'm')).toBeUndefined();
    expect((await store.stats('v', 'm')).frames).toBe(0);
  });

  it('a read-only cached provider throws on a miss instead of inferring', async () => {
    const inner = new TrackerFake();
    const c = new CachedPoseProvider(inner, new MemoryPoseCacheStore(), 'v', 'm', true);
    await c.init(OPTS);
    await expect(c.detect(FAKE_FRAME, 0)).rejects.toThrow('pose cache miss');
    expect(inner.detectCalls).toBe(0);
  });
});

describe('mask downscale', () => {
  it('scales the long edge to 256 and keeps aspect', () => {
    const m = downscaleMask(new Float32Array(1920 * 1080).fill(1), 1920, 1080, 256);
    expect([m.width, m.height]).toEqual([256, 144]);
    expect(m.data.every((v) => v === 255)).toBe(true);
  });

  it('area-averages', () => {
    // 4x2 -> 2x1: left half [0,1,0,1] avg 0.5, right half all 1.
    const src = new Float32Array([0, 1, 1, 1, 1, 0, 1, 1]);
    const m = downscaleMask(src, 4, 2, 2);
    expect(Array.from(m.data)).toEqual([128, 255]);
  });

  it('never upscales', () => {
    const m = downscaleMask(new Float32Array(100 * 50), 100, 50, 256);
    expect([m.width, m.height]).toEqual([100, 50]);
  });
});
