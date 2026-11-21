import { expect, test, type Page } from '@playwright/test';
import type { PoseFrame } from '../../src/core';

type PoseModule = typeof import('../../src/pose');

/**
 * Runs the real MediaPipe worker (CDN wasm + heavy model) on a public
 * MediaPipe sample image, presented as a short synthetic clip (the image
 * panned a few pixels per frame). Skips if the CDN is unreachable.
 * Logs ms/frame for GPU and CPU delegates and the compressed mask size.
 */
const IMAGE_URL = 'https://storage.googleapis.com/mediapipe-assets/pose.jpg';
const FRAMES = 20;

let image: Buffer | undefined;

test.beforeAll(async () => {
  try {
    const r = await fetch(IMAGE_URL);
    if (r.ok) image = Buffer.from(await r.arrayBuffer());
  } catch {
    image = undefined;
  }
});

interface ClipResult {
  present: number;
  personCounts: number[];
  landmarkLengths: number[];
  maskSize: [number, number] | null;
  nose: [number, number];
  leftWristX: number;
  rightWristX: number;
  inferenceMs: number[];
  maskCompressedBytes: number;
  frameBytes: number;
  cache: { first: number; second: number; secondHits: number; identical: boolean; storedFrames: number };
  repeatedTimestampOk: boolean;
}

async function runClip(page: Page, delegate: 'GPU' | 'CPU'): Promise<ClipResult> {
  await page.route('**/__fixture/pose.jpg', (route) => route.fulfill({ body: image!, contentType: 'image/jpeg' }));
  await page.goto('/dev/pose.html');
  return page.evaluate(
    async ({ delegate, frames }) => {
      const pose = (await import('/src/pose/index.ts' as string)) as PoseModule;
      const blob = await (await fetch('/__fixture/pose.jpg')).blob();
      const src = await createImageBitmap(blob);
      const W = 960;
      const H = 540;
      const canvas = new OffscreenCanvas(W, H);
      const g = canvas.getContext('2d')!;
      const frameAt = (i: number) => {
        g.fillStyle = '#000';
        g.fillRect(0, 0, W, H);
        // Fit height, pan 3 px per frame: a short synthetic clip.
        const s = H / src.height;
        g.drawImage(src, (W - src.width * s) / 2 + i * 3 - 30, 0, src.width * s, H);
        return createImageBitmap(canvas);
      };
      const ts = (i: number) => Math.round((i * 1e6) / 30);
      const mp = new pose.MediaPipePoseProvider({ delegate });
      const store = new pose.MemoryPoseCacheStore();
      const cached = new pose.CachedPoseProvider(mp, store, 'synthetic-clip', mp.modelId);
      await cached.init({ maxPeople: 1, segmentation: true });
      const out: PoseFrame[] = [];
      const inferenceMs: number[] = [];
      for (let i = 0; i < frames; i++) {
        const bmp = await frameAt(i);
        out.push(await cached.detect(bmp, ts(i)));
        inferenceMs.push(mp.lastInferenceMs);
        bmp.close();
      }
      const first = cached.counters.inferenceCalls;
      // Second render: new wrapper, same store; must not run inference.
      const again = new pose.CachedPoseProvider(mp, store, 'synthetic-clip', mp.modelId);
      await again.init({ maxPeople: 1, segmentation: true });
      let identical = true;
      for (let i = 0; i < frames; i++) {
        const bmp = await frameAt(i);
        const f = await again.detect(bmp, ts(i));
        bmp.close();
        identical &&= f.landmarks.every((v: number, k: number) => v === out[i]!.landmarks[k]);
        identical &&= f.mask!.data.every((v: number, k: number) => v === out[i]!.mask!.data[k]);
      }
      // Repeated / rewound timestamps must not break MediaPipe's increasing-timestamp rule.
      let repeatedTimestampOk = true;
      try {
        const bmp = await frameAt(0);
        await mp.detect(bmp, ts(0));
        await mp.detect(bmp, ts(0));
        bmp.close();
      } catch {
        repeatedTimestampOk = false;
      }
      const last = out[out.length - 1]!;
      const enc = await pose.encodePoseFrame(last);
      const lm = last.landmarks;
      const stats = await store.stats('synthetic-clip', mp.modelId);
      mp.dispose();
      return {
        present: out.filter((f) => f.present).length,
        personCounts: out.map((f) => f.personCount),
        landmarkLengths: out.map((f) => f.landmarks.length),
        maskSize: last.mask ? [last.mask.width, last.mask.height] : null,
        nose: [lm[0], lm[1]],
        leftWristX: lm[15 * 4],
        rightWristX: lm[16 * 4],
        inferenceMs,
        maskCompressedBytes: enc.byteLength - 40 - lm.length * 4,
        frameBytes: enc.byteLength,
        cache: { first, second: again.counters.inferenceCalls, secondHits: again.counters.hits, identical, storedFrames: stats.frames },
        repeatedTimestampOk,
      } as ClipResult;
    },
    { delegate, frames: FRAMES },
  );
}

for (const delegate of ['GPU', 'CPU'] as const) {
  test(`MediaPipe worker detects a person (${delegate} delegate) and the cache serves a second pass`, async ({ page }) => {
    test.skip(!image, 'MediaPipe sample image (CDN) unreachable');
    const logs: string[] = [];
    page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
    let r: ClipResult;
    try {
      r = await runClip(page, delegate);
    } catch (e) {
      throw new Error(`${String(e)}\n${logs.join('\n')}`);
    }
    const warm = r.inferenceMs.slice(3).sort((a, b) => a - b);
    const median = warm[Math.floor(warm.length / 2)]!;
    const framesFor6Min60 = 6 * 60 * 60;
    console.log(
      `[pose ${delegate}] median inference ${median.toFixed(1)} ms/frame (first ${r.inferenceMs[0]!.toFixed(0)} ms); ` +
        `mask ${r.maskSize?.join('x')} deflated ${r.maskCompressedBytes} B, frame ${r.frameBytes} B -> ` +
        `${((r.frameBytes * framesFor6Min60) / 1e6).toFixed(1)} MB per 6 min @ 60 fps`,
    );
    expect(r.present).toBe(FRAMES);
    expect(new Set(r.personCounts)).toEqual(new Set([1]));
    expect(new Set(r.landmarkLengths)).toEqual(new Set([33 * 4]));
    expect(r.maskSize).toEqual([256, 144]);
    // Sample image: standing figure in the middle, arms spread wide.
    expect(r.nose[0]).toBeGreaterThan(0.35);
    expect(r.nose[0]).toBeLessThan(0.65);
    expect(r.nose[1]).toBeLessThan(0.5);
    expect(Math.abs(r.leftWristX - r.rightWristX)).toBeGreaterThan(0.3);
    expect(r.cache).toEqual({ first: FRAMES, second: 0, secondHits: FRAMES, identical: true, storedFrames: FRAMES });
    expect(r.repeatedTimestampOk).toBe(true);
    // Budget: < 300 MB for 6 min @ 60 fps.
    expect(r.frameBytes * framesFor6Min60).toBeLessThan(300e6);
  });
}

test('IndexedDB store persists across page loads', async ({ page }) => {
  await page.goto('/dev/pose.html');
  const write = await page.evaluate(async () => {
    const pose = (await import('/src/pose/index.ts' as string)) as PoseModule;
    const store = await pose.IdbPoseCacheStore.open('pose-test-db');
    await store.clear('vid', 'model');
    const lm = new Float32Array(132).map((_, i) => i / 132);
    const frame = { present: true, personCount: 1, landmarks: lm, mask: { width: 4, height: 2, data: new Uint8Array([0, 255, 255, 0, 1, 2, 3, 4]) }, sourceTimestampUs: 33333, sourceWidth: 960, sourceHeight: 540 };
    await store.put({ videoHash: 'vid', modelId: 'model', timestampUs: 33333 }, await pose.encodePoseFrame(frame));
    store.close();
    return true;
  });
  expect(write).toBe(true);
  await page.reload();
  const read = await page.evaluate(async () => {
    const pose = (await import('/src/pose/index.ts' as string)) as PoseModule;
    const store = await pose.IdbPoseCacheStore.open('pose-test-db');
    const inner: import('../../src/core').PoseProvider = { init: async () => {}, detect: async () => { throw new Error('inference called'); }, dispose: () => {} };
    const c = new pose.CachedPoseProvider(inner, store, 'vid', 'model');
    await c.init({ maxPeople: 1, segmentation: true });
    const f = await c.detect({} as ImageBitmap, 33333);
    const miss = await store.get({ videoHash: 'vid', modelId: 'other', timestampUs: 33333 });
    const stats = await store.stats('vid', 'model');
    return { lm5: f.landmarks[5], mask: Array.from(f.mask!.data), counters: c.counters, miss: miss === undefined, stats };
  });
  expect(read.lm5).toBeCloseTo(5 / 132, 6);
  expect(read.mask).toEqual([0, 255, 255, 0, 1, 2, 3, 4]);
  expect(read.counters).toEqual({ inferenceCalls: 0, hits: 1, misses: 0 });
  expect(read.miss).toBe(true);
  expect(read.stats.frames).toBe(1);
});

test('a model whose SHA-256 does not match the pinned hash fails init loudly', async ({ page }) => {
  test.skip(!image, 'CDN unreachable');
  await page.goto('/dev/pose.html');
  const r = await page.evaluate(async () => {
    const pose = (await import('/src/pose/index.ts' as string)) as PoseModule;
    const bad = new pose.MediaPipePoseProvider({ modelSha256: '0'.repeat(64) });
    try {
      await bad.init({ maxPeople: 1, segmentation: false });
      return 'loaded';
    } catch (e) {
      return String(e);
    } finally {
      bad.dispose();
    }
  });
  expect(r).toContain('integrity check failed');
  expect(r).toContain(`expected ${'0'.repeat(64)}`);
});
