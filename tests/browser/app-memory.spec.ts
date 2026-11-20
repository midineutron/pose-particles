import { expect, test } from '@playwright/test';
import { appRender, ensurePersonVideo, openApp } from './app-helpers';

/**
 * Criterion 4 through the real app pipeline (opt-in: APP_MEMORY=1): a
 * APP_MEMORY_MINUTES (default 6) 1080p60 render with the real audio pre-pass,
 * resolveParams, PoseParticleSim + post, source video decode, cache +
 * smoothing and Mp4EncoderSink (H.264 + AAC) streamed to OPFS. Only MediaPipe
 * is replaced by deterministic synthetic poses behind the real IndexedDB cache
 * (6 minutes of inference would dominate the run). Asserts JS heap growth from
 * minute 1 to the end < 200 MB and reports render speed per minute (a GPU-side
 * leak or fragmentation shows up as a slowdown).
 */
const MINUTES = Number(process.env.APP_MEMORY_MINUTES ?? 6);
const COUNT = Number(process.env.APP_MEMORY_COUNT ?? 1_000_000);
const FPS = 60;

test.use({
  launchOptions: {
    args: ['--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--js-flags=--expose-gc'],
  },
});

test(`criterion 4 (app pipeline): ${MINUTES} min 1080p60 render keeps JS heap flat`, async ({ page }) => {
  test.skip(process.env.APP_MEMORY !== '1', 'set APP_MEMORY=1 to run the long app-pipeline memory render');
  const seconds = MINUTES * 60;
  test.setTimeout(seconds * 1000 * 6 + 300_000);
  const video = await ensurePersonVideo(seconds, 30, 540);
  test.skip(!video, 'person fixture unavailable (offline?)');
  const logs: string[] = [];
  await openApp(page, logs);
  const r = await appRender(page, {
    synthSeconds: seconds,
    videoUrl: video,
    output: '1080p60',
    count: COUNT,
    target: 'opfs',
    name: 'app-memory.mp4',
    syntheticPose: true,
    clearCache: true,
    memoryEvery: FPS * 10,
  });
  expect(r.frames).toBe(seconds * FPS);
  expect(r.cacheHits).toBe(seconds * 30); // the render reads every source frame from the pre-pass cache

  const mb = (b: number) => b / 2 ** 20;
  const min1 = r.memory.find(([f]) => f >= 60 * FPS)!;
  const end = r.memory[r.memory.length - 1]!;
  const peak = Math.max(...r.memory.filter(([f]) => f >= 60 * FPS).map(([, b]) => b));
  // Render speed per minute (fps) from the wall-clock stamps on the samples.
  const perMinute: string[] = [];
  for (let m = 0; m < MINUTES; m++) {
    const a = r.memory.find(([f]) => f >= m * 60 * FPS)!;
    const b = r.memory.find(([f]) => f >= (m + 1) * 60 * FPS) ?? end;
    perMinute.push(((b[0] - a[0]) / ((b[2] - a[2]) / 1000)).toFixed(1));
  }
  console.log(
    `[crit4 app] ${r.frames} frames, ${COUNT} particles in ${r.elapsedSec.toFixed(0)} s (${r.renderFps.toFixed(1)} fps); ` +
      `${(r.bytes / 1e6).toFixed(0)} MB written; heap min1 ${mb(min1[1]).toFixed(1)} MB, end ${mb(end[1]).toFixed(1)} MB, ` +
      `peak ${mb(peak).toFixed(1)} MB, growth ${mb(end[1] - min1[1]).toFixed(1)} MB; fps per minute ${perMinute.join(' ')}`,
  );
  await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('app-memory.mp4').catch(() => {}));
  expect(r.memory.length).toBeGreaterThan(MINUTES * 6 - 1);
  expect(mb(end[1] - min1[1])).toBeLessThan(200);
  expect(mb(peak - min1[1])).toBeLessThan(200);
  expect(logs.filter((l) => l.startsWith('[pageerror]') || /VideoFrame.*garbage collected/i.test(l))).toEqual([]);
});
